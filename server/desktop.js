// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Desktop app: serves the same web client on localhost, forwards everything
// to the shared server (REMOTE_URL) with the user's desktop token, and
// compiles locally against a mirror of the project - the Pi can't compile
// for everyone. Projects the user owns are kept as a real copy in LOCAL_DIR
// (default Documents\LatexIDE), synced both ways while online; offline, tree,
// files and compile come from that copy. Other GETs fall back to a cache, Yjs
// keeps editing alive in the browser's IndexedDB.
require('./lib/secureFiles').applyUmask();
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const httpProxy = require('http-proxy');
// Shared projects bring other people's files: latexmkrc stays off here, whatever the environment says (#111).
delete process.env.LATEXMK_ALLOW_RC;
const { compile, findMainCandidate, OUT_DIR, pdfNameFor, pdfStatus } = require('./lib/compile');
const synctex = require('./lib/synctex');
const wordcount = require('./lib/wordcount');
const { safeErrors } = require('./lib/errors');
const { buildTree, pickStartFile, isTextFile } = require('./lib/fsTree');
const { syncFolder, moveDir, conflictName, sha1, syncTargets, flushAll, staleNotice, writeAtomic } = require('./lib/localSync');
const legal = require('./lib/legal');
const { resolveOpenPath } = require('./lib/openPath');
const { checkUrl, verifyDownload, updateSource } = require('./lib/desktopAssets');
const { rawMime, setUserContentHeaders } = require('./lib/userContent');
const { securityHeaders, cspReportHandler, REPORT_PATH: CSP_REPORT_PATH } = require('./lib/securityHeaders');
const os = require('os');
const { Readable, pipeline } = require('stream');
const { spawn, execFileSync } = require('child_process');

const PORT = Number(process.env.PORT) || 3178;
const DATA = process.env.LATEX_IDE_DATA || path.join(__dirname, '..', 'desktop-data');
const CONFIG_PATH = path.join(DATA, 'config.json');
const CACHE_DIR = path.join(DATA, 'cache');
const MIRROR_DIR = path.join(DATA, 'mirror');
const SYNC_DIR = path.join(DATA, 'sync');
const APP_VERSION = require('../package.json').version;
const LOCAL_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const LOCAL_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const CSRF_COOKIE = 'csrfToken';
const launchKey = require('./lib/launchKey');
const LAUNCH_KEY = launchKey.generate();

fs.mkdirSync(CACHE_DIR, { recursive: true });
require('./lib/secureFiles').tightenSecrets(DATA);
fs.mkdirSync(MIRROR_DIR, { recursive: true });

// --- small helpers ---

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 }); // config.json holds the desktop token (#168)
  fs.renameSync(tmp, file);
}

let config = readJson(CONFIG_PATH, {});
// Written by the installer (dir page "lokale Kopie") / build-release.ps1 (update source).
const readInstallJson = (name) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
};
const install = readInstallJson('install.json');
// Server address: built into the installer by the server it was downloaded from
// (server.json, written by LatexIDE.iss / shipped in the macOS zip).
const REMOTE = String(process.env.REMOTE_URL || readInstallJson('server.json').remoteUrl || '').replace(/\/+$/, '');
if (!REMOTE) {
  console.error('Keine Server-Adresse: REMOTE_URL setzen oder die App über die Weboberfläche des Servers neu herunterladen.');
  process.exit(1);
}
// The setting in the app (config) beats the installer's default; the env var beats both.
let LOCAL_DIR = path.resolve(process.env.LATEX_IDE_LOCAL || config.localDir || install.localDir || path.join(os.homedir(), 'Documents', 'LatexIDE'));
fs.mkdirSync(LOCAL_DIR, { recursive: true });
function setToken(token) {
  config = { ...config, token: token || undefined };
  writeJson(CONFIG_PATH, config);
}

// Resolve a server-supplied relative path strictly inside dir.
function inside(dir, rel) {
  const abs = path.resolve(dir, String(rel || ''));
  if (abs !== dir && !abs.startsWith(dir + path.sep)) throw new Error('Ungültiger Pfad.');
  return abs;
}

function cookieValue(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

let netAbort = new AbortController(); // all running remote() calls: aborted when we go offline
class Offline extends Error {}
Offline.prototype.fatal = true; // syncFolder: abort instead of collecting it as a per-file error

// Circuit breaker: once offline, requests fail at once (no timeout per request);
// pingRemote() below flips the state back as soon as the server answers again.
// stream: the time limit only covers the arrival of the headers (big downloads may take longer).
async function remote(pathAndQuery, { method = 'GET', headers = {}, body, stream = false } = {}) {
  await firstPing; // at most 2 s after start: online state is known before the first request
  if (!online) throw new Offline('offline');
  let res;
  const ac = new AbortController();
  const limit = method === 'GET' ? 15000 : 120000;
  const timer = stream ? setTimeout(() => ac.abort(), limit) : null;
  try {
    res = await fetch(REMOTE + pathAndQuery, {
      method,
      headers: { ...headers, Authorization: `Bearer ${config.token}` },
      body,
      signal: AbortSignal.any([netAbort.signal, stream ? ac.signal : AbortSignal.timeout(limit)]),
      redirect: 'manual',
    });
    clearTimeout(timer);
  } catch (e) {
    clearTimeout(timer);
    setOnline(false);
    throw new Offline(e.message);
  }
  // Funnel down / Pi off: Tailscale answers with 502/503/504 instead of a refused connection.
  // A 5xx from the app itself (X-Latex-IDE header, e.g. LanguageTool down) goes to the client as is.
  if (tunnelDown(res)) {
    setOnline(false);
    throw new Offline(`HTTP ${res.status}`);
  }
  if (res.status === 401) setToken(null); // revoked or expired - log in again
  return res;
}
const tunnelDown = (res) => [502, 503, 504].includes(res.status) && !res.headers.get('x-latex-ide');
let online = true;
let reopening = null;
const wsSockets = new Set(); // proxied browser sockets - dropped when we go offline so the client notices at once

function setOnline(v) {
  if (v === online) return;
  online = v;
  if (v) {
    setImmediate(syncAll); // back online: merge the offline copy
    reopening = reopenOnServer().catch(() => {}).finally(() => (reopening = null)); // the proxy waits for it
  } else {
    for (const s of wsSockets) s.destroy();
    netAbort.abort();
    netAbort = new AbortController();
  }
}

// Active health check: any HTTP answer except the tunnel's 502-504 (no app header) = server reachable.
// Every 2 s with a 2 s limit -> offline shows within ~4 s, recovery within ~2 s.
let pinging = false;
async function pingRemote() {
  if (pinging) return;
  pinging = true;
  try {
    const r = await fetch(REMOTE + '/', { method: 'HEAD', signal: AbortSignal.timeout(2000), redirect: 'manual' });
    setOnline(!tunnelDown(r));
  } catch {
    setOnline(false);
  } finally {
    pinging = false;
  }
}
setInterval(pingRemote, 2000).unref();
// Start without a connection: the local copy may be behind the server (#212). Cleared by the next clean syncAll.
let startNotice = '';
const firstPing = pingRemote().then(() => {
  if (!online) startNotice = staleNotice(REMOTE);
}); // don't assume online until the server answered once (max. 2 s)

async function remoteJson(pathAndQuery) {
  const res = await remote(pathAndQuery);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

// --- app ---

const app = express();
// Express 4 does not catch rejected promises from async handlers (crash in Node >= 15).
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Same security headers as the server (#115), on every answer: own pages, local routes and the
// /api proxy (it only forwards content-type/-disposition/cache-control, never the server's headers).
app.use(securityHeaders());
app.use(safeErrors); // #256: keine lokalen Pfade in Fehlermeldungen

// DNS rebinding / other local sites: only our own origin may talk to us.
app.use((req, res, next) => {
  if (!LOCAL_HOSTS.has(req.headers.host)) return res.status(421).end('Falscher Host.');
  if (!cookieValue(req, CSRF_COOKIE)) {
    res.append('Set-Cookie', `${CSRF_COOKIE}=${crypto.randomBytes(24).toString('hex')}; Path=/; SameSite=Strict`);
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.path.startsWith('/api/')) {
    const c = cookieValue(req, CSRF_COOKIE);
    if (!c || req.get('X-CSRF-Token') !== c) {
      return res.status(403).json({ error: 'CSRF-Prüfung fehlgeschlagen. Bitte Seite neu laden.' });
    }
  }
  next();
});

// Start-Schlüssel (#163): ohne Cookie 403. /desktop-callback kommt als Cross-Site-Navigation vom Server (das
// SameSite=Strict-Cookie fehlt dort) und ist durch den einmaligen state geschützt.
const launchAuth = launchKey.middleware(LAUNCH_KEY);
// /licenses und /source (#243) öffnet die Electron-App im Standardbrowser, der das Cookie nicht hat; beide sind öffentlich.
const NO_KEY = new Set(['/desktop-callback', '/licenses', '/source']);
app.use((req, res, next) => (NO_KEY.has(req.path) ? next() : launchAuth(req, res, next)));

// CSP violation reports of the local pages (outside /api: no CSRF token needed).
app.post(CSP_REPORT_PATH, ...cspReportHandler());

// --- login via the server's web UI ---

const pendingStates = new Set();

app.get('/desktop/login', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  pendingStates.add(state);
  res.redirect(`${REMOTE}/?desktop=${PORT}&state=${state}`);
});

app.get('/desktop-callback', (req, res) => {
  const { token, state } = req.query;
  if (!state || !pendingStates.delete(String(state)) || !/^lide_[\w-]+$/.test(String(token || ''))) {
    return res.status(400).send('Ungültige oder abgelaufene Anmeldung. Bitte die Desktop-App neu starten.');
  }
  setToken(String(token));
  setImmediate(syncAll);
  process.emit('lide-login'); // Electron shell reloads its window
  // Kein 302: nach einer Cross-Site-Navigation würde der Browser das Strict-Cookie auch beim Redirect weglassen.
  res.type('html').send('<!doctype html><meta http-equiv="refresh" content="0;url=/"><a href="/">Weiter</a>');
});

app.get('/api/desktop/info', (req, res) => {
  res.json({
    desktop: true,
    connected: !!config.token,
    remote: REMOTE,
    online,
    localDir: LOCAL_DIR,
    version: APP_VERSION,
    warnings: [...syncWarnings.values()],
    staleNotice: startNotice,
    localOnly: config.localOnly || [],
    updateSource: updateSource({ remote: REMOTE }).kind,
  });
});

// "Öffnen mit" (#212): Dateipfad aus ?open= -> Projekt der lokalen Kopie + relativer Pfad (nie absolute Pfade zurück).
app.get('/api/desktop/resolve-open', (req, res) => {
  const hit = resolveOpenPath(String(req.query.path || ''), owned.map((p) => ({ projectId: p.projectId, dir: localDirOf(p) })));
  let ok = false;
  try {
    ok = !!hit && fs.statSync(path.resolve(String(req.query.path))).isFile();
  } catch {}
  res.json(ok ? hit : { error: 'not-found' });
});

// Per-project opt-out "nur lokal" (#212): the project is no longer synced with the server copy.
app.post('/api/desktop/project-sync', express.json(), (req, res) => {
  const { projectId, enabled } = req.body || {};
  if (typeof projectId !== 'string' || !projectId || typeof enabled !== 'boolean') return res.status(400).json({ error: 'projectId und enabled erforderlich.' });
  const set = new Set(config.localOnly || []);
  if (enabled) set.delete(projectId);
  else set.add(projectId);
  config = { ...config, localOnly: [...set] };
  writeJson(CONFIG_PATH, config);
  if (enabled) syncWarnings.delete(projectId);
  res.json({ ok: true, localOnly: config.localOnly });
});

// --- local copy folder (settings) ---
// Moves all owned project folders to a new location: copy, verify count + size, only then
// delete the old ones. Sync is paused meanwhile.
app.post('/api/desktop/local-dir', express.json(), ah(async (req, res) => {
  const dir = String((req.body && req.body.dir) || '').trim();
  if (process.env.LATEX_IDE_LOCAL) return res.status(409).json({ error: 'Ordner ist per Umgebungsvariable LATEX_IDE_LOCAL festgelegt.' });
  if (!dir || !path.isAbsolute(dir)) return res.status(400).json({ error: 'Bitte einen absoluten Pfad angeben.' });
  const target = path.resolve(dir);
  if (target === LOCAL_DIR) return res.json({ ok: true, localDir: LOCAL_DIR, moved: 0 });
  const rel = (a, b) => b === a || b.startsWith(a + path.sep);
  if (rel(LOCAL_DIR, target) || rel(target, LOCAL_DIR)) return res.status(400).json({ error: 'Alter und neuer Ordner dürfen sich nicht überschneiden.' });
  if (fs.existsSync(target) && (!fs.statSync(target).isDirectory() || fs.readdirSync(target).some((n) => !['.DS_Store', 'Thumbs.db', 'desktop.ini'].includes(n)))) {
    return res.status(400).json({ error: 'Der Zielordner muss leer oder neu sein.' });
  }
  if (moving) return res.status(409).json({ error: 'Verschieben läuft bereits.' });
  moving = true;
  try {
    await syncing; // let a running sync finish, then wait for queued per-project syncs
    await syncLock;
    const names = owned.map((p) => path.basename(localDirOf(p)));
    const old = LOCAL_DIR;
    // Switch to the verified copy before the originals are deleted (see moveDir).
    const { moved, failed } = moveDir(old, target, names, () => {
      writeJson(CONFIG_PATH, { ...config, localDir: target });
      config = { ...config, localDir: target };
      LOCAL_DIR = target;
      if (current && current.owned && current.dir.startsWith(old + path.sep)) {
        current = { ...current, dir: path.join(target, path.relative(old, current.dir)) };
        try {
          writeJson(path.join(MIRROR_DIR, 'current.json'), current); // cache only, the next compile rewrites it
        } catch {}
      }
    });
    const warning = failed.length ? `Der alte Ordner konnte nicht vollständig entfernt werden (${failed.join(', ')}), bitte ${old} von Hand aufräumen.` : undefined;
    if (warning) console.warn(warning);
    res.json({ ok: true, localDir: target, moved, warning });
  } catch (e) {
    internalError(req, res, e);
  } finally {
    moving = false;
  }
}));

// --- auto-update from the server ---
// The server offers the desktop build of its own version (fetched from GitHub,
// see server/lib/desktopAssets.js), so app and server always match.

// '0.2.0' > '0.1.9'; ignores a leading v.
function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

const UPDATE_OS = { win32: 'windows', darwin: 'macos' }[process.platform];

// Erst wenn der neue Prozess wirklich läuft, darf sich die App beenden (#282).
async function launch(cmd, args) {
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
      child.once('error', reject).once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  } catch (e) {
    throw new Error(`Das Update konnte nicht gestartet werden (${e.code || 'unbekannter Fehler'}). Die App läuft weiter.`);
  }
}

let latest = null; // version offered by the server
let installing = false;
app.get('/api/desktop/update', ah(async (req, res) => {
  try {
    if (!config.token) throw new Error('nicht angemeldet');
    const rel = await remoteJson('/api/desktop/release');
    latest = UPDATE_OS && rel[UPDATE_OS] ? rel.version : null;
    res.json({ available: !!latest && newer(latest, APP_VERSION), version: rel.version, current: APP_VERSION });
  } catch (e) {
    res.json({ available: false, current: APP_VERSION, error: e.message }); // offline / no release yet: stay quiet
  }
}));

// Windows: downloads the setup to Temp, starts it silently (keeps the chosen dirs, restarts the app)
// and exits, so the installer can replace node.exe and the server files.
// macOS: unpacks the ZIP over ~/Applications/LatexIDE/app (node/ and install.json stay) and
// restarts via the LatexIDE.command starter that install.command created one level up.
app.post('/api/desktop/update/install', ah(async (req, res) => {
  if (!latest) return res.status(400).json({ error: 'Kein Update bekannt.' });
  if (installing) return res.status(409).json({ error: 'Update wird bereits installiert.' });
  installing = true;
  try {
    checkUrl(REMOTE); // never run code fetched over plain http (#147)
    const r = await fetch(`${REMOTE}/api/desktop/download/${UPDATE_OS}`, {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: 'error', // only from REMOTE itself, never a redirect target
      signal: AbortSignal.timeout(900000),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    verifyDownload(buf, r.headers.get('x-content-sha256')); // corrupt/truncated/swapped → abort before writing (#147)
    // Wie beim Schließen des Fensters: erst alle lokalen Änderungen zum Server (#282). Was dabei nicht
    // durchgeht, bleibt in der lokalen Kopie und wird beim nächsten Start abgeglichen.
    await flushForQuit();
    if (process.platform === 'darwin') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'latexide-update-'));
      const zip = path.join(tmp, 'update.zip');
      fs.writeFileSync(zip, buf);
      execFileSync('ditto', ['-x', '-k', zip, path.join(tmp, 'x')]);
      const appDir = path.join(__dirname, '..');
      for (const name of fs.readdirSync(path.join(tmp, 'x'))) {
        if (name === 'install.command') continue;
        fs.rmSync(path.join(appDir, name), { recursive: true, force: true });
        fs.cpSync(path.join(tmp, 'x', name), path.join(appDir, name), { recursive: true });
      }
      fs.rmSync(tmp, { recursive: true, force: true });
      const starter = path.join(appDir, '..', 'LatexIDE.command');
      await launch('/bin/bash', ['-c', 'sleep 2; exec /bin/bash "$0"', starter]);
      res.json({ ok: true });
      return setTimeout(() => process.exit(0), 500);
    }
    const exe = path.join(os.tmpdir(), `LatexIDE-Setup-${latest}.exe`);
    fs.writeFileSync(exe, buf);
    await launch(exe, ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART']);
    res.json({ ok: true });
    setTimeout(() => process.exit(0), 500);
  } catch (e) {
    installing = false;
    res.status(502).json({ error: e.message });
  }
}));

// Only forgets the token locally - the server-side entry can be revoked in
// the web UI (Profil → Verbundene Desktop-Apps).
app.post('/api/auth/logout', (req, res) => {
  setToken(null);
  res.json({ ok: true });
});

// Lokaler LanguageTool (nur Loopback): der Proxy umgeht CORS/Mixed Content des Browsers.
app.post('/api/languagetool-local', express.json({ limit: '2mb' }), ah(async (req, res) => {
  let u;
  // "localhost:8081" ohne Schema wie im Client als http:// lesen.
  const raw = String(req.body.url || '').trim();
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw); } catch { return res.status(400).json({ error: 'Ungültige Adresse.' }); }
  if (!/^https?:$/.test(u.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
    return res.status(400).json({ error: 'Nur lokale Adressen (localhost) erlaubt.' });
  }
  const language = /^[a-z]{2}(-[A-Z]{2})?$/.test(req.body.language) ? req.body.language : 'auto';
  try {
    const r = await fetch(u.origin + u.pathname.replace(/\/+$/, '').replace(/\/v2(\/check)?$/i, '') + '/v2/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: String(req.body.data || ''), language }),
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) throw new Error(`LanguageTool antwortet mit ${r.status}.`);
    res.json({ matches: (await r.json()).matches || [] });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
}));

// KI-Chat: der Browser darf per CSP nur localhost erreichen, Cloud-Anbieter gehen über diesen
// Proxy (Key kommt vom Client und wird nur durchgereicht). Nur die zwei OpenAI-kompatiblen Pfade.
app.post('/api/ai-local', express.json({ limit: '8mb' }), ah(async (req, res) => {
  let u;
  try { u = new URL(String(req.body.url || '')); } catch { return res.status(400).json({ error: 'Ungültige Adresse.' }); }
  if (!/^https?:$/.test(u.protocol) || !/\/(chat\/completions|models)$/.test(u.pathname)) return res.status(400).json({ error: 'Nur /chat/completions und /models erlaubt.' });
  const ac = new AbortController();
  res.on('close', () => ac.abort()); // Abbrechen im Chat beendet auch die Anfrage beim Anbieter
  try {
    const r = await fetch(u, {
      method: req.body.body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(req.body.key ? { Authorization: `Bearer ${req.body.key}` } : {}) },
      body: req.body.body ? JSON.stringify(req.body.body) : undefined,
      signal: ac.signal,
    });
    res.status(r.status).set('Content-Type', r.headers.get('content-type') || 'application/json');
    if (!r.body) return res.end();
    pipeline(Readable.fromWeb(r.body), res, () => {});
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: e.message });
  }
}));

app.use('/api', (req, res, next) => {
  if (!config.token) return res.status(401).json({ error: 'Desktop-App nicht angemeldet.', desktopLogin: true });
  next();
});

// --- local compile ---

let current = readJson(path.join(MIRROR_DIR, 'current.json'), null); // { projectId, dir, mainFile, settings, owned }
// Project the client last opened (from /api/projects/open and /api/tree). Offline answers
// (local copy, mirror, cache) must belong to the project the window shows, not to `current`.
let activeProjectId = current && current.projectId;
const wantedProject = (req) => req.get('x-project-id') || req.query.pid || activeProjectId;

// --- offline copy of owned projects ---

let owned = readJson(path.join(SYNC_DIR, 'owned.json'), []); // [{ name, projectId }]
const syncKey = (id) => String(id).replace(/[^\w-]/g, '_');
const ownedEntry = (projectId) => owned.find((p) => p.projectId === projectId);
const folderName = (name) => name.replace(/[<>:"/\\|?*]/g, '_');
// "Thesis" and "thesis" would share one folder on Windows/macOS: only then add the id, so
// existing folders keep their path (a now-missing folder just means a fresh download).
const defaultFolder = (p) => {
  const f = folderName(p.name).normalize('NFC').toLowerCase();
  const twin = owned.some((o) => o.projectId !== p.projectId && folderName(o.name).normalize('NFC').toLowerCase() === f);
  return twin ? `${folderName(p.name)} (${syncKey(p.projectId)})` : folderName(p.name);
};
// Folder = remembered mapping (config.folders, projectId -> folder name) or the name-based default.
const localDirOf = (p) => path.join(LOCAL_DIR, (config.folders && config.folders[p.projectId]) || defaultFolder(p));

// Every project folder carries a marker (never uploaded, see fsTree IGNORED_FILES). It, not just the
// name, says which project a folder belongs to: renamed project / case change / other account on
// the same server name -> the folder is found (and renamed) instead of created twice.
const MARKER = '.latex-ide-project.json';
const readMarker = (dir) => readJson(path.join(dir, MARKER), null);
const markerIsOurs = (m, p) => !!m && m.projectId === p.projectId && m.server === REMOTE;
function findFolder(p) {
  const known = config.folders && config.folders[p.projectId];
  if (known && fs.existsSync(path.join(LOCAL_DIR, known))) return known;
  try {
    for (const d of fs.readdirSync(LOCAL_DIR, { withFileTypes: true })) if (d.isDirectory() && markerIsOurs(readMarker(path.join(LOCAL_DIR, d.name)), p)) return d.name;
  } catch {}
  return null;
}
// Before a sync: decide the folder name (rename an existing one to the project's current name) and remember it.
function placeFolder(p) {
  const want = defaultFolder(p);
  let have = findFolder(p);
  if (have && have !== want) {
    const to = path.join(LOCAL_DIR, want);
    if (have.toLowerCase() === want.toLowerCase() || !fs.existsSync(to)) {
      try {
        fs.renameSync(path.join(LOCAL_DIR, have), to);
        have = want;
      } catch {} // in use (EBUSY/EPERM): keep the old name for now
    }
  }
  if (!have) {
    const m = readMarker(path.join(LOCAL_DIR, want));
    have = m && !markerIsOurs(m, p) ? `${folderName(p.name)} (${syncKey(p.projectId)})` : want; // foreign marker: not ours to take
  }
  if (!config.folders || config.folders[p.projectId] !== have) {
    config = { ...config, folders: { ...config.folders, [p.projectId]: have } };
    writeJson(CONFIG_PATH, config);
  }
}
function writeMarker(p, dir) {
  const m = { projectId: p.projectId, name: p.name, server: REMOTE };
  const cur = readMarker(dir);
  if (fs.existsSync(dir) && JSON.stringify(cur) !== JSON.stringify(m)) fs.writeFileSync(path.join(dir, MARKER), JSON.stringify(m, null, 2));
}

// One sync at a time: the periodic run and a compile must not touch a folder together.
let syncLock = Promise.resolve();
const isLocalOnly = (p) => (config.localOnly || []).includes(p.projectId);
function syncOwned(p) {
  if (isLocalOnly(p)) {
    // "nur lokal" (#212): never touch the server copy, just hand out the local folder (compile still works)
    const meta = readJson(path.join(SYNC_DIR, syncKey(p.projectId) + '.meta.json'), {});
    return Promise.resolve({ dir: localDirOf(p), mainFile: meta.mainFile, settings: meta.settings, conflicts: [], errors: [], skipped: [] });
  }
  const run = syncLock.then(() => syncOwnedNow(p));
  syncLock = run.catch(() => {});
  return run;
}

const syncWarnings = new Map(); // projectId -> text for the UI (/api/desktop/info), until a clean sync

async function syncOwnedNow(p) {
  const q = `project=${encodeURIComponent(p.projectId)}`;
  const need = async (res, what) => {
    if (!res.ok) throw Object.assign(new Error(`${what} fehlgeschlagen (HTTP ${res.status})`), { status: res.status });
    return res;
  };
  placeFolder(p);
  const dir = localDirOf(p); // syncFolder creates it (missing folder = fresh download)
  const r = await syncFolder(dir, path.join(SYNC_DIR, syncKey(p.projectId) + '.json'), {
    manifest: () => remoteJson(`/api/collab/manifest?${q}`),
    download: async (rel) => Buffer.from(await (await need(await remote(`/api/raw?${q}&path=${encodeURIComponent(rel)}`), rel)).arrayBuffer()),
    upload: async (rel, buf, base) =>
      need(await remote(`/api/collab/raw?${q}&path=${encodeURIComponent(rel)}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'if-match': base }, body: buf }), rel),
    remove: async (rel, base) => need(await remote(`/api/collab/raw?${q}&path=${encodeURIComponent(rel)}`, { method: 'DELETE', headers: base ? { 'if-match': base } : {} }), rel),
  });
  writeMarker(p, dir);
  writeJson(path.join(SYNC_DIR, syncKey(p.projectId) + '.meta.json'), { mainFile: r.mainFile, settings: r.settings });
  if (r.conflicts.length) console.log(`Offline-Konflikte in ${p.name}: ${r.conflicts.join(', ')} (lokale Fassung als *.offline-konflikt.* abgelegt)`);
  const warn = [r.warning, r.errors.length && `Nicht synchronisiert: ${r.errors.join('; ')}`, r.conflicts.length && `Offline-Konflikt, lokale Fassung gesichert als *.offline-konflikt.*: ${r.conflicts.join(', ')}`, r.skipped.length && `Dateien unterscheiden sich nur in Groß-/Kleinschreibung, nicht offline synchronisiert: ${r.skipped.join(', ')}`].filter(Boolean).join(' ');
  if (warn) {
    console.warn(`Sync ${p.name}: ${warn}`);
    syncWarnings.set(p.projectId, `${p.name}: ${warn}`);
  } else syncWarnings.delete(p.projectId);
  return { ...r, dir };
}

async function refreshOwned() {
  owned = (await remoteJson('/api/collab/owned')).projects;
  writeJson(path.join(SYNC_DIR, 'owned.json'), owned);
}

let syncing = null;
let moving = false; // folder move in progress: no sync
function syncAll() {
  if (syncing || moving || !config.token) return syncing;
  syncing = (async () => {
    try {
      await refreshOwned();
      for (const p of owned) {
        try {
          await syncOwned(p);
        } catch (e) {
          if (e instanceof Offline) throw e;
          console.error(`Sync ${p.name}: ${e.message}`);
        }
      }
      startNotice = ''; // reached the server and synced: the copy is current again
    } catch (e) {
      if (!(e instanceof Offline)) console.error('Sync:', e.message);
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}
// Editor/server traffic on /ws and /yjs (own typing, other users, web) = something changed:
// pull the open owned project into the local copy 2 s after the first message (throttle, not
// debounce: steady typing/cursor traffic would otherwise postpone the sync forever).
let syncTimer = null;
function scheduleSync() {
  const own = online && !moving && current && current.owned && ownedEntry(current.projectId);
  if (!own || syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncOwned(own).catch((e) => {
      if (!(e instanceof Offline)) console.error(`Sync ${own.name}: ${e.message}`);
    });
  }, 2000);
}
fs.mkdirSync(SYNC_DIR, { recursive: true });
// Safety net only (web edits while no Yjs traffic reaches the app): scheduleSync() does the real work.
setInterval(syncAll, 5 * 60 * 1000);
setTimeout(syncAll, 2000);

// Bring the mirror of the active project up to date: fetch changed files,
// drop removed ones. Offline: keep using the last mirror.
async function syncMirror(want) {
  let man;
  try {
    man = await remoteJson('/api/collab/manifest' + (want ? '?pid=' + encodeURIComponent(want) : ''));
  } catch (e) {
    if (!(e instanceof Offline)) throw e;
    const c = offlineProject(want);
    if (c) {
      if (c !== current) writeJson(path.join(MIRROR_DIR, 'current.json'), (current = c));
      return c;
    }
    throw Object.assign(new Error('Offline: Dieses Projekt liegt nicht lokal vor - Kompilieren erst wieder mit Verbindung zum Server.'), { status: 503, offline: true });
  }
  // Own project: compile straight in the offline copy (after a two-way sync).
  if (!ownedEntry(man.projectId)) await refreshOwned(); // new project or first run after login
  const own = ownedEntry(man.projectId);
  if (own) {
    const r = await syncOwned(own);
    current = { projectId: man.projectId, dir: r.dir, mainFile: r.mainFile, settings: r.settings, owned: true };
    writeJson(path.join(MIRROR_DIR, 'current.json'), current);
    return current;
  }
  const dir = path.join(MIRROR_DIR, syncKey(man.projectId));
  fs.mkdirSync(dir, { recursive: true });
  const indexPath = path.join(dir, '.mirror.json');
  const index = readJson(indexPath, {}); // rel -> sha1 of what we wrote
  const wanted = new Set();
  const todo = [];
  for (const f of man.files) {
    const abs = inside(dir, f.path);
    wanted.add(f.path);
    if (index[f.path] !== f.sha1 || !fs.existsSync(abs)) todo.push(f);
  }
  // ponytail: 6 parallel downloads, whole files - chunked/rsync-like transfer if projects get huge
  for (let i = 0; i < todo.length; i += 6) {
    await Promise.all(
      todo.slice(i, i + 6).map(async (f) => {
        const res = await remote(`/api/raw?path=${encodeURIComponent(f.path)}`);
        if (!res.ok) throw new Error(`Download fehlgeschlagen: ${f.path} (HTTP ${res.status})`);
        const abs = inside(dir, f.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        writeAtomic(abs, Buffer.from(await res.arrayBuffer()));
        index[f.path] = f.sha1;
      })
    );
  }
  // A path that differs from a wanted one only in case is the same file on Windows/macOS:
  // drop it from the index, but do not delete the file that was just downloaded.
  const fold = (rel) => rel.normalize('NFC').toLowerCase();
  const wantedFolded = new Set([...wanted].map(fold));
  for (const rel of Object.keys(index)) {
    if (wanted.has(rel)) continue;
    if (!wantedFolded.has(fold(rel))) fs.rmSync(inside(dir, rel), { force: true });
    delete index[rel];
  }
  writeJson(indexPath, index);
  current = { projectId: man.projectId, dir, mainFile: man.mainFile, settings: man.settings || {} };
  writeJson(path.join(MIRROR_DIR, 'current.json'), current);
  return current;
}

let compileChain = Promise.resolve();

app.post('/api/compile', express.json({ limit: '50mb' }), (req, res) => {
  const run = compileChain.then(async () => {
    const proj = await syncMirror(wantedProject(req));
    if (!proj.mainFile) return { status: 400, body: { error: 'Keine .tex-Hauptdatei gefunden.' } };
    // Open editor texts are newer than the server copy (or the server is unreachable).
    // They reach the server through Yjs, so the next sync takes the server's version.
    const indexPath = proj.owned ? path.join(SYNC_DIR, syncKey(proj.projectId) + '.json') : path.join(proj.dir, '.mirror.json');
    const index = readJson(indexPath, {});
    for (const [rel, text] of Object.entries((req.body && req.body.overrides) || {})) {
      const abs = inside(proj.dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      // Edited outside the IDE and not synced yet: keep that version next to it (synced as a normal file).
      if (proj.owned && index[rel] && index[rel] !== 'ide' && fs.existsSync(abs)) {
        const cur = fs.readFileSync(abs);
        if (sha1(cur) !== index[rel] && !cur.equals(Buffer.from(String(text)))) {
          fs.writeFileSync(inside(proj.dir, conflictName(rel, (n) => fs.existsSync(inside(proj.dir, n)))), cur);
        }
      }
      fs.writeFileSync(abs, String(text));
      index[rel] = proj.owned ? 'ide' : 'local'; // forces a re-download on the next online sync
    }
    writeJson(indexPath, index);
    const result = await compile(proj.dir, proj.mainFile, proj.settings);
    return { status: 200, body: result };
  });
  compileChain = run.catch(() => {});
  run.then(
    ({ status, body }) => res.status(status).json(body),
    (e) => (e.offline || (e.status && e.status < 500) ? res.status(e.status || 500).json({ error: e.message, offline: e.offline }) : internalError(req, res, e))
  );
});

function requireCurrent(req, res) {
  // PDF/SyncTeX of the last compiled project only for the window that shows it.
  if (!current || current.projectId !== wantedProject(req)) {
    res.status(400).json({ error: 'Noch kein PDF vorhanden - zuerst kompilieren.' });
    return null;
  }
  return current;
}

app.post('/api/compile/clear-cache', (req, res) => {
  const proj = requireCurrent(req, res);
  if (!proj) return;
  fs.rmSync(path.join(proj.dir, OUT_DIR), { recursive: true, force: true });
  res.json({ ok: true });
});

app.get('/api/pdf', (req, res) => {
  const proj = requireCurrent(req, res);
  if (!proj) return;
  try {
    const abs = inside(proj.dir, req.query.path);
    if (!fs.existsSync(abs)) throw new Error('Datei nicht gefunden.');
    res.setHeader('Content-Type', 'application/pdf');
    setUserContentHeaders(res, 'application/pdf');
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(abs).pipe(res);
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

// #293: lokal gibt es nur das PDF des zuletzt kompilierten Projekts, sonst keines.
app.get('/api/pdf/status', (req, res) => {
  const mine = current && current.projectId === wantedProject(req) && current.mainFile;
  res.json(mine ? pdfStatus(current.dir, mainPdf(current), current.mainFile) : { path: null, stale: false });
});

// Online zählt der Server (Live-Stand), offline die lokale Kopie samt der offenen Editortexte.
app.post('/api/wordcount', express.json({ limit: '50mb' }), (req, res) => {
  const proj = offlineProject(wantedProject(req));
  if (!proj) return res.status(404).json({ error: 'Datei nicht gefunden oder nicht lesbar.' });
  try {
    res.json(wordcount.countWords(proj.dir, proj.mainFile, (req.body && req.body.texts) || {}));
  } catch {
    res.status(404).json({ error: 'Datei nicht gefunden oder nicht lesbar.' });
  }
});
app.get('/api/wordcount', (req, res, next) => {
  const proj = !online && offlineProject(wantedProject(req));
  if (!proj) return next();
  try {
    res.json(wordcount.countWords(proj.dir, proj.mainFile));
  } catch {
    res.status(404).json({ error: 'Datei nicht gefunden oder nicht lesbar.' });
  }
});

function mainPdf(proj) {
  const abs = path.join(proj.dir, OUT_DIR, pdfNameFor(proj.mainFile));
  return fs.existsSync(abs) ? abs : null;
}

app.get('/api/synctex/forward', ah(async (req, res) => {
  const proj = requireCurrent(req, res);
  if (!proj) return;
  const { file, line } = req.query;
  const pdf = mainPdf(proj);
  if (!file || !line) return res.status(400).json({ error: 'file und line sind erforderlich.' });
  if (!pdf) return res.status(400).json({ error: 'Noch kein PDF vorhanden - zuerst kompilieren.' });
  try {
    res.json(await synctex.forward(pdf, inside(proj.dir, file), line));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

app.get('/api/synctex/inverse', ah(async (req, res) => {
  const proj = requireCurrent(req, res);
  if (!proj) return;
  const { page, x, y } = req.query;
  const pdf = mainPdf(proj);
  if (!page || x === undefined || y === undefined) return res.status(400).json({ error: 'page, x und y sind erforderlich.' });
  if (!pdf) return res.status(400).json({ error: 'Noch kein PDF vorhanden - zuerst kompilieren.' });
  try {
    res.json(await synctex.inverseInProject(proj.dir, pdf, page, x, y));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

// --- offline: tree/files of the own project straight from the local copy ---

// Project opened from the offline copy: after reconnecting the server must switch to it too,
// or the client would load the project that was active before.
let offlineOpened = null;
async function reopenOnServer() {
  const name = offlineOpened;
  offlineOpened = null;
  const cached = name && readJson(cacheFile('/api/projects/list'), null);
  const projectId = cached && (JSON.parse(cached.body).localProjects || []).find((p) => p.name === name)?.id;
  if (projectId) await remote('/api/projects/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId }) }).catch(() => {});
}

// Offline dashboard: all owned projects from the local copy (shared ones stay as cached, but can't be opened).
function serveOfflineProjects(req, res) {
  const route = req.baseUrl + req.path;
  if (online || !owned.length || !['/api/projects/list', '/api/projects/open'].includes(route)) return false;
  const have = owned.filter((p) => fs.existsSync(localDirOf(p)));
  res.setHeader('X-Offline', '1');
  if (req.method === 'GET' && route === '/api/projects/list') {
    const cached = readJson(cacheFile(req.originalUrl), null);
    const base = cached ? JSON.parse(cached.body) : { labels: { labels: [], assign: {} }, labelColors: [] };
    res.json({
      ...base,
      activeProjectId: current && current.owned ? current.projectId : null,
      localProjects: have.map((p) => ({ name: p.name, id: p.projectId, lastModified: fs.statSync(localDirOf(p)).mtimeMs })),
    });
    return true;
  }
  if (req.method !== 'POST' || route !== '/api/projects/open') return false;
  let id = '';
  try {
    id = String(JSON.parse(req.body.toString('utf8')).projectId || '');
  } catch {}
  const p = have.find((x) => x.projectId === id);
  if (!p) {
    res.status(503).json({ error: 'Offline: Geteilte Projekte lassen sich nur mit Verbindung zum Server öffnen.', offline: true });
    return true;
  }
  const dir = localDirOf(p);
  const { mainFile, settings } = savedMeta(p, dir);
  current = { projectId: p.projectId, dir, mainFile, settings, owned: true };
  writeJson(path.join(MIRROR_DIR, 'current.json'), current);
  activeProjectId = p.projectId;
  offlineOpened = p.name;
  res.json({ projectName: path.basename(dir), mainFile, startFile: pickStartFile(dir), projectId: p.projectId, role: 'owner' });
  return true;
}

// Offline: the local copy (own project) or the last mirror of project `want` - never another project's.
// mainFile + settings of an owned project as of the last sync (fallback: guess).
function savedMeta(p, dir) {
  const m = readJson(path.join(SYNC_DIR, syncKey(p.projectId) + '.meta.json'), {});
  return { mainFile: m.mainFile && fs.existsSync(path.join(dir, m.mainFile)) ? m.mainFile : findMainCandidate(dir), settings: m.settings || {} };
}

function offlineProject(want) {
  if (current && current.projectId === want && fs.existsSync(current.dir)) return current;
  const own = ownedEntry(want);
  const dir = own && localDirOf(own);
  return dir && fs.existsSync(dir) ? { projectId: want, dir, ...savedMeta(own, dir), owned: true } : null;
}

function offlineCopy(req) {
  const c = !online && offlineProject(wantedProject(req));
  return c && c.owned ? c : null;
}

const LOCAL_GETS = new Set(['/api/tree', '/api/file', '/api/raw']);

// Answers from the offline copy; false = not applicable (other route/project).
function serveLocal(req, res) {
  if (serveOfflineProjects(req, res)) return true;
  const c = offlineCopy(req);
  if (!c || req.method !== 'GET' || !LOCAL_GETS.has(req.baseUrl + req.path)) return false;
  res.setHeader('X-Offline', '1');
  if (req.baseUrl + req.path === '/api/tree') {
    res.json({ tree: buildTree(c.dir), mainFile: c.mainFile, projectId: c.projectId });
    return true;
  }
  try {
    const abs = inside(c.dir, req.query.path);
    if (req.baseUrl + req.path === '/api/raw') {
      // Same types and sandbox as the server's /api/raw (#113): sendFile alone would serve .html as text/html.
      const type = rawMime(abs);
      res.setHeader('Content-Type', type);
      setUserContentHeaders(res, type);
      res.sendFile(abs, { headers: { 'Cache-Control': 'no-store' } });
      return true;
    }
    const buf = fs.readFileSync(abs);
    const text = isTextFile(req.query.path);
    res.json({ path: req.query.path, content: text ? buf.toString('utf8') : buf.toString('base64'), binary: !text });
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
  return true;
}

// --- everything else: forward to the server, cache GETs for offline use ---

// Project-bound answers (tree, comments, role, settings) are cached per project; the project
// list and account/desktop data are the same for every project.
const cacheFile = (url, projectId) => {
  const key = projectId && !/^\/api\/(projects|auth|desktop)\//.test(url) ? `${projectId} ${url}` : url;
  return path.join(CACHE_DIR, crypto.createHash('sha1').update(key).digest('hex') + '.json');
};
const checkedOwn = new Set();
const FORWARD_REQ = ['content-type', 'accept', 'x-project-id'];
const FORWARD_RES = ['content-type', 'content-disposition', 'cache-control'];

app.use('/api', express.raw({ type: () => true, limit: '200mb' }), ah(async (req, res) => {
  if (serveLocal(req, res)) return; // known offline: don't wait for the remote timeout
  const url = req.originalUrl;
  const headers = {};
  for (const h of FORWARD_REQ) if (req.headers[h]) headers[h] = req.headers[h];
  const hasBody = !['GET', 'HEAD'].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length;
  try {
    if (reopening) await reopening; // reconnected: let the server switch to the offline-opened project first
    const r = await remote(url, { method: req.method, headers, body: hasBody ? req.body : undefined, stream: true });
    if (r.status === 401) return res.status(401).json({ error: 'Desktop-Anmeldung abgelaufen.', desktopLogin: true });
    for (const h of FORWARD_RES) if (r.headers.get(h)) res.setHeader(h, r.headers.get(h));
    // Everything except JSON (PDF, zip, raw files) streams through: no buffering, no total time limit.
    if (!(r.headers.get('content-type') || '').includes('application/json') || !r.body) {
      // Project files from the app's origin (localhost): sandboxed here too, whatever the server sent (#113).
      setUserContentHeaders(res, r.headers.get('content-type'));
      res.status(r.status);
      if (!r.body) return res.end();
      return pipeline(Readable.fromWeb(r.body), res, () => {});
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (req.method === 'POST' && r.ok && req.path === '/projects/open') {
      try {
        activeProjectId = JSON.parse(buf.toString('utf8')).projectId || activeProjectId;
      } catch {}
    }
    // Remember which project is open, so offline tree/files/compile come from its copy or mirror.
    if (req.method === 'GET' && r.ok && req.path === '/tree') {
      try {
        const { projectId, mainFile } = JSON.parse(buf.toString('utf8'));
        // first time we see this project: the owned list may predate it (first start, new project)
        if (!ownedEntry(projectId) && !checkedOwn.has(projectId)) {
          checkedOwn.add(projectId);
          await refreshOwned().catch(() => {});
        }
        const own = ownedEntry(projectId);
        if (projectId && (!current || current.projectId !== projectId)) {
          current = own
            ? { projectId, dir: localDirOf(own), mainFile, settings: {}, owned: true }
            : { projectId, dir: path.join(MIRROR_DIR, syncKey(projectId)), mainFile, settings: {}, owned: false };
          writeJson(path.join(MIRROR_DIR, 'current.json'), current);
        }
        if (projectId) activeProjectId = projectId;
      } catch {}
    }
    if (req.method === 'GET' && r.ok && (r.headers.get('content-type') || '').includes('application/json')) {
      writeJson(cacheFile(url, wantedProject(req)), { contentType: r.headers.get('content-type'), body: buf.toString('utf8') });
    }
    res.status(r.status).end(buf);
  } catch (e) {
    if (!(e instanceof Offline)) return internalError(req, res, e);
    if (serveLocal(req, res)) return;
    const cached = req.method === 'GET' && readJson(cacheFile(url, wantedProject(req)), null);
    if (!cached) return res.status(503).json({ error: 'Server nicht erreichbar (offline).', offline: true });
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('X-Offline', '1');
    res.end(cached.body);
  }
}));

// --- static client ---

app.get('/', (req, res, next) => (config.token ? next() : res.redirect('/desktop/login')));
app.use(express.static(path.join(__dirname, '..', 'client')));
app.use('/dist', express.static(path.join(__dirname, '..', 'client', 'dist')));
app.use('/katex', express.static(path.join(__dirname, '..', 'node_modules', 'katex', 'dist')));
// Lizenzhinweise (MIT/BSD-Pflicht auch für das an den Browser gelieferte Bundle) und Quellcode (AGPL §6/§13), ohne Login.
app.get('/licenses', (req, res) => {
  res.type('text/plain; charset=utf-8').send(legal.licensesText());
});
app.get('/source', (req, res) => res.redirect(legal.SOURCE_LINK));

// Node errors carry absolute paths: 5xx answers get only a reference, the details go to the log.
function internalError(req, res, err) {
  const ref = crypto.randomBytes(4).toString('hex');
  console.error('[route]', ref, req.method, req.path, err);
  res.status(500).json({ error: `Interner Fehler (Referenz ${ref}).` });
}
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  internalError(req, res, err);
});

// --- websockets (/ws, /yjs) ---

const server = http.createServer(app);
const proxy = httpProxy.createProxyServer({ target: REMOTE, changeOrigin: true, ws: true, secure: true });
proxy.on('open', (proxySocket) => proxySocket.on('data', scheduleSync));
proxy.on('error', (err, req, socket) => {
  if (socket && socket.destroy) socket.destroy(); // client reconnects on its own
});

server.on('upgrade', (req, socket, head) => {
  const p = (req.url || '').split('?')[0];
  if (!config.token || !LOCAL_ORIGINS.has(req.headers.origin) || !launchKey.hasCookie(req, LAUNCH_KEY) || !(p === '/ws' || p.startsWith('/yjs/'))) {
    return socket.destroy();
  }
  if (!online) return socket.destroy(); // offline: fail fast, the client retries
  wsSockets.add(socket);
  socket.on('close', () => wsSockets.delete(socket));
  delete req.headers.cookie;
  proxy.ws(req, socket, head, { headers: { authorization: `Bearer ${config.token}`, origin: new URL(REMOTE).origin } });
  socket.on('data', scheduleSync);
});

process.on('unhandledRejection', (e) => console.error('[desktop] unbehandelte Promise-Ablehnung:', e));

// Window close in the Electron shell (#212): push all local changes to the server before quitting.
// Offline or failing projects stay local (the two-way sync picks them up at the next start), nothing is lost.
async function flushForQuit(onProgress) {
  await new Promise((r) => setTimeout(r, 1500)); // let the last editor changes reach the local copy
  await Promise.race([syncing, new Promise((r) => setTimeout(r, 20000))]).catch(() => {});
  if (!config.token) return { ok: true, offline: false, synced: [], pending: [] };
  return flushAll(syncTargets(owned, config.localOnly), syncOwned, { online: () => online, onProgress });
}
module.exports = { flushForQuit, PORT, DATA, REMOTE, LAUNCH_KEY: () => LAUNCH_KEY };

// Zweiter Start bei belegtem Port: nur den Browser mit dem Schlüssel des laufenden Prozesses öffnen.
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  if (process.env.LIDE_ELECTRON) return process.emit('lide-listen-error', e); // main.js zeigt den Dialog (#278)
  if (!process.env.LOCAL_NO_BROWSER) launchKey.openRunning(DATA, PORT);
  process.exit(0);
});

server.listen(PORT, '127.0.0.1', () => {
  launchKey.save(DATA, LAUNCH_KEY);
  console.log(`LaTeX IDE Desktop: http://localhost:${PORT}  (Server: ${REMOTE}, Daten: ${DATA})`);
  if (legal.SOURCE_WARNING) console.warn(`[source] Warnung: ${legal.SOURCE_WARNING}`);
  if (!process.env.LOCAL_NO_BROWSER) launchKey.openBrowser(`http://localhost:${PORT}/?k=${LAUNCH_KEY}`);
});
