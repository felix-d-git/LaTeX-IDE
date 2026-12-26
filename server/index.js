// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
require('./lib/secureFiles').applyUmask();
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
// Relative DATA_DIR (.env.example: ./data) against the repo root, before any module reads it:
// otherwise project roots are relative here and absolute elsewhere (Yjs, sync) and never match.
if (process.env.DATA_DIR) process.env.DATA_DIR = require('path').resolve(__dirname, '..', process.env.DATA_DIR);
// Verschluesselter Datenspeicher: muss vor allen Modulen laufen, die DATA_DIR lesen.
const vault = require('./lib/vault');
vault.start();
require('./lib/secureFiles').tightenSecrets(process.env.DATA_DIR || require('path').join(__dirname, '..'));
{
  const dataErr = require('./lib/fsTree').dataDirError(process.env.DATA_DIR || require('path').join(__dirname, '..'));
  if (dataErr) {
    console.error(`[start] ${dataErr}`);
    process.exit(1);
  }
}

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const cookieParser = require('cookie-parser');
const { WebSocketServer } = require('ws');
const { ZipArchive } = require('archiver');

const { canonRel, buildTree, findByName, pickStartFile, isTextFile, safeResolve, assertUserPath, isIgnored, decodeText, toUtf8Text, NOT_UTF8_MSG } = require('./lib/fsTree');
const { compile, findMainCandidate, mainPathError, OUT_DIR, BACKEND, pdfNameFor, pdfStatus } = require('./lib/compile');
// tectonic has no openin_any=p: a document could \input other users' projects or auth-data.json.
if (BACKEND !== 'latexmk') throw new Error('TEX_BACKEND=tectonic ist nur für die Desktop-App erlaubt (liest Dateien außerhalb des Projekts).');
const { searchProject, collectRefs } = require('./lib/search');
const pipeZip = require('./lib/pipeZip');
const { safeErrors } = require('./lib/errors');
const { startWatcher } = require('./lib/watcher');
const projects = require('./lib/projects');
const treeOps = require('./lib/treeOps');
const comments = require('./lib/comments');
const history = require('./lib/history');
const limits = require('./lib/limits');
const synctex = require('./lib/synctex');
const wordcount = require('./lib/wordcount');
const exporter = require('./lib/export');
const { fetchUrl } = require('./lib/fetchUrl');
const { createDesktopAssets } = require('./lib/desktopAssets');
const state = require('./state');
const auth = require('./lib/auth');
const mailer = require('./lib/mailer');
const authMw = require('./lib/authMiddleware');
const { audit, clip, recent: auditRecent, warning: auditWarning, TRAVERSAL } = require('./lib/audit');
const collab = require('./lib/collab');
const { createMcp, textPath, capPerms } = require('./lib/mcp');
const legal = require('./lib/legal');
const { rawMime, setUserContentHeaders } = require('./lib/userContent');
const { securityHeaders, cspReportHandler, REPORT_PATH: CSP_REPORT_PATH } = require('./lib/securityHeaders');

// compileMode 'individual' (default): every user compiles into their own
// subfolder and only sees their own PDF; 'group': one shared output for all.
function outRelFor(root, userId) {
  return state.getProjectSettings(root).compileMode === 'group' ? OUT_DIR : path.join(OUT_DIR, `u-${userId}`);
}

// Saved main file, repaired if it was renamed/moved/deleted meanwhile: falls back to the auto-detected one (and saves it).
function mainFileOf(root) {
  const saved = state.getMainFile(root);
  if (saved) {
    try {
      if (fs.statSync(safeResolve(root, saved)).isFile()) return saved;
    } catch {}
  }
  let found = null;
  try {
    found = findMainCandidate(root) || null;
  } catch {}
  if (found !== saved) state.setMainFile(root, found);
  return found;
}

function activeMainPdfAbs(root, userId) {
  const main = mainFileOf(root);
  if (!main) return null;
  return path.join(root, outRelFor(root, userId), pdfNameFor(main));
}

const PORT = process.env.PORT || 3077;
const PROJECTS_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..'), 'projects');
// Files the host admin has to see (update request, one-time admin password). With the vault DATA_DIR is
// tmpfs in the container -> VAULT_DIR, which the host sees (vault.js ignores files there that aren't entries).
const HOST_DIR = process.env.DATA_KEY && process.env.VAULT_DIR ? process.env.VAULT_DIR : process.env.DATA_DIR || path.join(__dirname, '..');

const app = express();
// #146: routes match case-sensitively, so path checks in middleware (REVIEWER_BLOCKED) see exactly what the routes serve.
app.set('case sensitive routing', true);
// Express 4 ignores rejected promises of async handlers (Node then kills the process) -> pass them on to the error middleware.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
// Behind Tailscale Funnel/serve: real client IP (rate limits) + https for baseUrl. Only loopback by default;
// other proxies (e.g. the Tailscale container in docker-compose.pi.yml) via TRUST_PROXY (express syntax). Never a whole LAN: X-Forwarded-For would be spoofable.
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
// Marks every answer as coming from the app itself: the desktop app treats 502-504 only without it
// (= tunnel/proxy, server unreachable) as offline, not e.g. a LanguageTool failure.
app.use((req, res, next) => {
  res.setHeader('X-Latex-IDE', '1');
  next();
});
// CSP, X-Frame-Options, nosniff, Referrer-Policy on every answer (#115); CSP_REPORT_ONLY=1 = only report.
app.use(securityHeaders());
app.use(safeErrors); // #256: keine Serverpfade in Fehlermeldungen
// Container-Healthcheck: vor der Session-Middleware, damit die Probe keine Sitzungen anlegt.
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));
const launchKey = require('./lib/launchKey');
const LOCAL_KEY = launchKey.generate();
// Lokal ohne Login: nur Anfragen an localhost annehmen (sonst könnte eine Webseite per DNS-Rebinding mitlesen).
if (authMw.LOCAL_MODE) {
  app.use((req, res, next) => (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '') ? next() : res.status(403).end()));
  // #163: Start-Schlüssel (?k= im vom Server geöffneten Link -> HttpOnly-Cookie), sonst könnte jeder lokale Prozess/OS-Benutzer mit.
  // /licenses und /source (#243) sind öffentlich und öffnen auch im Standardbrowser ohne Cookie.
  const launchAuth = launchKey.middleware(LOCAL_KEY);
  app.use((req, res, next) => (req.path === '/licenses' || req.path === '/source' ? next() : launchAuth(req, res, next)));
}
// CSP-Verstöße ins Server-Log; vor Session/CSRF, der Browser sendet die Berichte ohne Token.
app.post(CSP_REPORT_PATH, ...cspReportHandler());
// #150: kleines Limit vor Session/CSRF/Auth (sonst Pre-Auth-DoS per 50-MB-Bodies). Die wenigen Routen
// mit großen JSON-Bodies parsen selbst per bigJson, erst nach der Anmeldung.
const BIG_JSON_PATHS = new Set(['/mcp', '/api/ai/tool', '/api/tree/upload', '/api/dictionary', '/api/languagetool']);
const smallJson = express.json({ limit: '256kb' });
const bigJson = express.json({ limit: '50mb' });
app.use((req, res, next) => (BIG_JSON_PATHS.has(req.path) ? next() : smallJson(req, res, next)));
// Express 5 leaves req.body undefined without a body; the routes destructure it.
app.use((req, res, next) => { req.body ??= {}; next(); });
// The remembered folder sizes (#259) only survive a series of uploads: anything else may change them.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.path !== '/api/tree/upload') limits.forgetSizes();
  next();
});
app.use(cookieParser());
app.use(authMw.createSessionMiddleware());
app.use(authMw.ensureCsrfCookie);
app.use(authMw.checkCsrf);
app.use(express.static(path.join(__dirname, '..', 'client')));
app.use('/dist', express.static(path.join(__dirname, '..', 'client', 'dist')));
app.use('/katex', express.static(path.join(__dirname, '..', 'node_modules', 'katex', 'dist')));
// Lizenzhinweise (MIT/BSD-Pflicht auch für das an den Browser gelieferte Bundle) und Quellcode (AGPL §13), ohne Login.
app.get('/licenses', (req, res) => {
  res.type('text/plain; charset=utf-8').send(legal.licensesText());
});
app.get('/source', (req, res) => res.redirect(legal.SOURCE_LINK));

// Fehlende/gesperrte Datei beim Streamen: 404 statt unbehandeltem Stream-Fehler (Server-Absturz).
function streamFile(res, abs) {
  fs.createReadStream(abs)
    .on('error', () => {
      if (res.headersSent) return res.destroy();
      res.removeHeader('Content-Disposition');
      res.removeHeader('Content-Type');
      res.status(404).json({ error: 'Datei nicht gefunden.' });
    })
    .pipe(res);
}

let wss = null;
let yjsWss = null;
let yjsReviewerWss = null; // same /yjs, but small maxPayload for reviewers

// Rights changed (password changed/reset, account deleted): drop all of the user's sockets;
// the current, still valid session reconnects by itself.
function closeUserSockets(userId) {
  for (const s of [wss, yjsWss, yjsReviewerWss]) if (s) s.clients.forEach((c) => c.userId === userId && c.close(1008, 'session changed'));
}
// Logout ends this session only; the user's other devices stay connected (#259).
function closeSessionSockets(sessionId) {
  for (const s of [wss, yjsWss, yjsReviewerWss]) if (s) s.clients.forEach((c) => c.sessionId === sessionId && c.close(1008, 'session changed'));
}
const lastAutocompileAt = new Map(); // root -> timestamp, throttles autocompile-on-save
const AUTOCOMPILE_THROTTLE_MS = 5000;

// userId = who saved; null (collab persist) = everyone who has the project open.
// Throttled calls are not dropped: the last one is replayed once the window is over.
const autocompileTimers = new Map(); // root -> timer of the pending trailing run
function maybeAutocompile(root, userId) {
  const settings = state.getProjectSettings(root);
  if (!settings.autocompile) return;
  const wait = AUTOCOMPILE_THROTTLE_MS - (Date.now() - (lastAutocompileAt.get(root) || 0));
  if (wait > 0) {
    if (!autocompileTimers.has(root)) {
      const t = setTimeout(() => {
        autocompileTimers.delete(root);
        maybeAutocompile(root, null);
      }, wait);
      t.unref();
      autocompileTimers.set(root, t);
    }
    return;
  }
  lastAutocompileAt.set(root, Date.now());
  const main = mainFileOf(root);
  if (!main) return;
  const users = userId ? [userId] : [...new Set([...(wss ? wss.clients : [])].filter((c) => c.userId && wsRoot(c) === root).map((c) => c.userId))];
  if (settings.compileMode === 'group') users.splice(1);
  for (const u of users) {
    try {
      runCompile(root, main, u, undefined, { auto: true }).catch(() => {});
    } catch (e) {
      // Compile cap per user reached: skip this autocompile run.
    }
  }
}

// Multiple users can have different projects open at the same time, so
// broadcasts and file watchers must be scoped per project root instead of
// the single global watcher/broadcast-to-everyone the tool used as a
// single-user MVP. Each ws client only receives events for the root that is
// project the window subscribed to ({type:'subscribe', projectId}), so several
// windows of one account can work in different projects at the same time.
const watchersByRoot = new Map(); // root -> { watcher, refCount }

// ws.root: undefined = never subscribed (old client: follows the user's last opened project),
// null = subscribed to nothing (project gone), else the subscribed root.
const wsRoot = (c) => (c.root === undefined ? state.getActiveRoot(c.userId) : c.root);

function wsSubscribe(ws, root) {
  if (wsRoot(ws) === root && ws.root !== undefined) return;
  if (ws.root) releaseWatcher(ws.root);
  ws.root = root;
  if (root) ensureWatcher(root);
}

// The project is gone for the windows showing it (moved, archived, deleted, share revoked):
// tell them and stop their events. userId = only that user's windows.
function kickRoot(root, userId) {
  if (!wss) return;
  const data = JSON.stringify({ type: 'projectGone', projectId: projectIdOf(root) });
  wss.clients.forEach((c) => {
    if (c.root !== root || (userId && c.userId !== userId)) return;
    if (c.readyState === 1) c.send(data);
    wsSubscribe(c, null);
  });
  // Live text sync of the removed user stops too (otherwise it keeps receiving/sending updates).
  for (const s of [yjsWss, yjsReviewerWss]) if (userId && s) s.clients.forEach((c) => c.root === root && c.userId === userId && c.close(1008, 'access revoked'));
}

// onlyUserId: restrict to one user's connections (per-user compile events).
function broadcast(root, msg, onlyUserId) {
  if (!wss) return;
  // projectId: a window still showing another project (active project switched elsewhere) ignores it.
  const data = JSON.stringify({ ...msg, projectId: projectIdOf(root) });
  wss.clients.forEach((client) => {
    if (onlyUserId && client.userId !== onlyUserId) return;
    if (client.readyState === 1 && client.userId && wsRoot(client) === root) {
      client.send(data);
    }
  });
}

// A file/folder in the project was renamed/moved (newRel) or deleted (newRel = null) by the app:
// open editors and the comments follow it. Not for watcher events (external edits, desktop
// delete+put renames) - their comments stay and get re-attached by comments.listAll.
function pathMoved(root, oldRel, newRel) {
  collab.onPathMoved(root, oldRel, newRel);
  state.movePathInMainFile(root, oldRel, newRel);
  if (comments.movePath(root, oldRel, newRel)) broadcast(root, { type: 'commentsChanged', path: newRel || oldRel });
}

// The window's project: X-Project-Id / ?pid= (path below projects/), else the user's last opened one.
// ponytail: opening a project (POST /api/projects/open) only moves "last opened"; windows keep their pid.
function windowRoot(req) {
  const user = req.user;
  const pid = req.get('X-Project-Id') || req.query.pid;
  const gone = (status, error) => ({ status, body: { error, projectGone: true } });
  if (!pid) {
    const root = state.getActiveRoot(user.id);
    if (!root || !fs.existsSync(root)) return { status: 400, body: { error: 'Kein aktives Projekt geoeffnet.' } };
    if (!canAccessRoot(user, root)) return gone(403, 'Kein Zugriff mehr auf dieses Projekt.');
    return { root };
  }
  const active = state.getActiveRoot(user.id);
  // The last opened project may lie outside projects/ (admin opened an arbitrary folder).
  let root = active && String(pid) === projectIdOf(active) ? active : path.resolve(PROJECTS_DIR, String(pid));
  if (root !== active && (!isInside(PROJECTS_DIR, root) || root === path.resolve(PROJECTS_DIR))) return gone(404, 'Projekt nicht gefunden.');
  if (!fs.existsSync(root) || isParked(root)) return gone(404, 'Dieses Projekt ist nicht mehr verfügbar.');
  // Access can be revoked (share removed) while a window still shows the project.
  if (!canAccessRoot(user, root)) return gone(403, 'Kein Zugriff mehr auf dieses Projekt.');
  return { root };
}

function requireRoot(req, res) {
  const r = windowRoot(req);
  if (!r.root) res.status(r.status).json(r.body);
  return r.root || null;
}

// Desktop offline copy syncs every project the user owns, not just the active
// one: ?project=<projectId> selects it (owner/admin only), else the active root.
function requireSyncRoot(req, res) {
  if (!req.query.project) return requireRoot(req, res);
  const root = path.resolve(PROJECTS_DIR, String(req.query.project));
  if (!isInside(PROJECTS_DIR, root) || root === path.resolve(PROJECTS_DIR) || !fs.existsSync(root) || !canManageRoot(req.user, root)) {
    res.status(404).json({ error: 'Projekt nicht gefunden.' });
    return null;
  }
  return root;
}

function isInside(dir, p) {
  const d = path.resolve(dir);
  const r = path.resolve(p);
  return r === d || r.startsWith(d + path.sep);
}

// Owner = the user whose projects folder contains the root. Admin owns the
// top-level projects/ (except users/), and may open any path anyway.
function ownerIdOf(root) {
  const usersDir = path.join(PROJECTS_DIR, 'users');
  if (isInside(usersDir, root)) return path.relative(usersDir, path.resolve(root)).split(path.sep)[0];
  const admin = auth.users.find((u) => u.isAdmin);
  return admin ? admin.id : null;
}

function canManageRoot(user, root) {
  return user.isAdmin || ownerIdOf(root) === user.id;
}

// In the owner's trash or archive: members keep their share (back after restore), but no access meanwhile.
function isParked(root) {
  return [projects.TRASH_DIRNAME, projects.ARCHIVE_DIRNAME].includes(path.basename(path.dirname(path.resolve(root))));
}

function canAccessRoot(user, root) {
  if (!user || !root) return false;
  if (canManageRoot(user, root)) return true;
  return !isParked(root) && state.getShares(path.resolve(root)).includes(user.id);
}

function sharedRootsOf(userId) {
  return state.sharedRootsFor(userId).filter((r) => !isParked(r));
}

// Label key of an own project: folder name, '.trash/<name>', '.archive/<name>'.
const labelKeyOf = (projectsDir, root) => path.relative(projectsDir, root).split(path.sep).join('/');

// Before a project folder is moved (also the one that is open right now, #255): nothing typed may be lost.
function saveOpenDocs(root) {
  if (!collab.flushRoot(root)) throw new Error('Offene Änderungen konnten nicht gespeichert werden, das Projekt bleibt unverändert.');
}

// Owner moved a project folder: per-root state, the label and its watcher go along. Users who had
// it open follow a rename; into trash/archive it's dropped as their active project.
function projectMoved(req, projectsDir, oldRoot, newRoot) {
  kickRoot(path.resolve(oldRoot));
  state.moveRoot(oldRoot, newRoot, isParked(newRoot) ? null : newRoot);
  auth.moveMcpProject(projectIdOf(oldRoot), isParked(newRoot) ? null : projectIdOf(newRoot));
  state.moveLabelKey(req.user.id, labelKeyOf(projectsDir, oldRoot), labelKeyOf(projectsDir, newRoot));
  const w = watchersByRoot.get(path.resolve(oldRoot));
  if (w) {
    w.watcher.close();
    watchersByRoot.delete(path.resolve(oldRoot));
    if (!isParked(newRoot)) {
      ensureWatcher(path.resolve(newRoot));
      watchersByRoot.get(path.resolve(newRoot)).refCount = w.refCount;
    }
  }
}

// New project folder (create/copy/import) or permanently deleted one: no leftovers of an earlier project at that path.
function projectFresh(req, projectsDir, root) {
  state.dropRoot(root);
  auth.moveMcpProject(projectIdOf(root), null);
  state.moveLabelKey(req.user.id, labelKeyOf(projectsDir, root), null);
}

// 'owner' | 'editor' | 'reviewer' (read + comment only) | 'viewer' (read + compile only) | null
function roleOf(user, root) {
  if (!user || !root) return null;
  if (canManageRoot(user, root)) return 'owner';
  const key = path.resolve(root);
  return state.getShares(key).includes(user.id) ? state.getRole(key, user.id) : null;
}

// Stable id of a project for collab rooms / client caches: path below projects/.
function projectIdOf(root) {
  return path.relative(PROJECTS_DIR, path.resolve(root)).split(path.sep).join('/');
}

function ensureWatcher(root) {
  const entry = watchersByRoot.get(root);
  if (entry) {
    entry.refCount += 1;
    return;
  }
  const onEvent = (msg) => {
    // Edited on disk outside the IDE -> fold into the live doc; clients get it via Yjs.
    // Unsaved typing is merged with it; on a conflict both versions are kept (collab.foldDisk).
    if (msg.type === 'fileChanged') collab.applyExternalText(root, msg.path, msg.content);
    if (msg.type === 'fileDeleted') collab.onPathMoved(root, msg.path, null);
    broadcast(root, msg);
  };
  watchersByRoot.set(root, { watcher: startWatcher(root, onEvent), refCount: 1 });
}

function releaseWatcher(root) {
  const entry = watchersByRoot.get(root);
  if (!entry) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    entry.watcher.close();
    watchersByRoot.delete(root);
  }
}

// Admin keeps using the pre-existing top-level projects/ folder as-is; every other, newly
// invited user gets their own isolated subfolder so accounts can't see each
// other's files.
function userProjectsDir(user) {
  if (user.isAdmin) return PROJECTS_DIR;
  const dir = path.join(PROJECTS_DIR, 'users', user.id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// --- Auth (public - no login required) ---

// #151: absolute links (reset/verify mails, invites, desktop installer) never come from the request's
// Host/X-Forwarded-* alone (Host-header poisoning). PUBLIC_URL, otherwise only an allowed host:
// ALLOWED_HOSTS (comma/space separated host[:port]) or the server itself on loopback; local mode
// already rejects every other host (DNS-rebinding check above). Otherwise null = no link.
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
if (/^https/i.test(PUBLIC_URL) && String(process.env.COOKIE_SECURE).trim().toLowerCase() === 'false') console.warn('[security] PUBLIC_URL ist https, aber COOKIE_SECURE=false: Cookies ohne Secure-Attribut. COOKIE_SECURE entfernen oder auf true setzen.');
const ALLOWED_HOSTS = new Set([
  ...String(process.env.ALLOWED_HOSTS || '').split(/[\s,]+/).filter(Boolean),
  ...['localhost', '127.0.0.1', '[::1]'].map((h) => `${h}:${PORT}`),
].map((h) => h.toLowerCase()));
function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const host = String(req.get('host') || '').toLowerCase();
  return authMw.LOCAL_MODE || ALLOWED_HOSTS.has(host) ? `${req.protocol}://${host}` : null;
}
const NO_BASE_URL = 'PUBLIC_URL ist nicht gesetzt (oder der Host fehlt in ALLOWED_HOSTS) - es werden keine Links per Mail verschickt.';
function requireBaseUrl(req, res, next) {
  req.linkBase = baseUrl(req);
  if (req.linkBase) return next();
  console.warn(`[auth] ${req.path}: Host ${JSON.stringify(req.get('host') || '')} nicht erlaubt - ${NO_BASE_URL}`);
  res.status(503).json({ error: NO_BASE_URL });
}

// Only failed attempts use up the budget (many users behind one IP); separate buckets per purpose.
const failed = (res) => res.statusCode >= 400 && res.statusCode !== 429;
const limitLogin = authMw.rateLimit('login', 10, 15 * 60 * 1000, undefined, { countIf: failed });
// Per account (normalized login), independent of the IP: XFF/IP rotation cannot guess one password endlessly.
const limitLoginAccount = authMw.rateLimit('login-acct', 20, 15 * 60 * 1000, (req) => String((req.body && (req.body.login || req.body.email)) || '').trim().toLowerCase(), { countIf: failed });
const limitPassword = authMw.rateLimit('password', 10, 15 * 60 * 1000, undefined, { countIf: failed });
const limitRegister = authMw.rateLimit('register', 10, 60 * 60 * 1000);
const limitMail = authMw.rateLimit('mail', 5, 15 * 60 * 1000);
const limitMailTest = authMw.rateLimit('mail-test', 5, 15 * 60 * 1000);
const limitToken =authMw.rateLimit('token', 30, 15 * 60 * 1000, undefined, { countIf: failed });
const limitShare = authMw.rateLimit('share', 30, 15 * 60 * 1000, undefined, { countIf: failed });
const limitImport = authMw.rateLimit('import', 30, 15 * 60 * 1000);
const limitMcp = authMw.rateLimit('mcp', 300, 60 * 1000);
const limitCompile = authMw.rateLimit('compile', 20, 60 * 1000, (req) => req.user.id);
const limitSearch = authMw.rateLimit('search', 30, 60 * 1000, (req) => req.user.id);
// Dieselbe Begrenzung für das MCP-Werkzeug search (Aufruf ohne echten req/res).
function compileAllowed(user) {
  let ok = true;
  limitCompile({ user }, { set() {}, on() {}, status() { ok = false; return { json() {} }; } }, () => {});
  return ok;
}
function searchAllowed(user) {
  let ok = true;
  limitSearch({ user }, { set() {}, on() {}, status() { ok = false; return { json() {} }; } }, () => {});
  return ok;
}
// Resource limits (#158): env = default, admin values from auth-data.json apply immediately.
limits.setOverrides(auth.getSettings().limits);
// 413 (quota) / 507 (free space) as error with status; the surrounding catch passes e.status on.
// The one quota + free space check before writing. Growth only: making files smaller or deleting
// must work over the quota too.
function checkSpace(user, addBytes) {
  if (addBytes > 0) limits.checkQuota(user, userProjectsDir(user), addBytes);
  limits.checkFree(PROJECTS_DIR, Math.max(0, addBytes));
}

// Space in a project counts for its owner, whoever writes (#253).
function checkRootSpace(root, addBytes) {
  const owner = auth.findUserById(ownerIdOf(root));
  if (owner) checkSpace(owner, addBytes);
}

// Bytes a write replaces.
function fileSize(abs) {
  try {
    const st = fs.statSync(abs);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

// Live edits are never refused (typed text must not get lost), the windows only get a hint.
// ponytail: walks the owner's folder at most once a minute; cache sizes if that gets slow.
const quotaChecked = new Map(); // ownerId -> time of the last check
function warnQuota(root) {
  const id = ownerIdOf(root);
  if (Date.now() - (quotaChecked.get(id) || 0) < 60000) return;
  quotaChecked.set(id, Date.now());
  const owner = auth.findUserById(id);
  try {
    if (owner) limits.checkQuota(owner, userProjectsDir(owner), 0);
  } catch (e) {
    broadcast(root, { type: 'quotaExceeded', message: `${e.message} Änderungen an geöffneten Dateien werden weiterhin gespeichert.` });
  }
}
// Local mode has no mail and only one login-free account: these routes have nothing to do there.
const notLocal = (req, res, next) => (authMw.LOCAL_MODE ? res.status(404).json({ error: 'Im lokalen Modus nicht verfügbar.' }) : next());

// Admin-chosen SMTP (auth-data.json) overrides .env; apply at startup.
{
  const s = auth.getSettings().smtp;
  if (s) mailer.setSmtp(s);
}
// Verification mode: mail (default) | admin | auto. Without working SMTP "mail" falls back to
// auto, otherwise invitees of a host without mail server could never log in.
const VERIFY_MODES = ['mail', 'admin', 'auto'];
const verifyMode = () => {
  const m = auth.getSettings().verifyMode || 'mail';
  return m === 'mail' && !mailer.isConfigured() ? 'auto' : m;
};

// Never throws (see mailer.sendMailSafe); result.error is set when delivery failed.
function sendVerifyMail(req, user) {
  const token = auth.createVerifyToken(user.id);
  return mailer.sendMailSafe({
    to: user.email,
    subject: 'LaTeX-IDE - E-Mail-Adresse bestätigen',
    text: `Hallo ${user.username || ''},\n\nbitte bestätige deine E-Mail-Adresse (Link gültig 48 Stunden):\n${req.linkBase}/?verify=${token}\n\nFalls du dich nicht registriert hast, ignoriere diese Mail.`,
  });
}

// Nur gültig/ungültig, damit die Anmeldeseite bei verbrauchten Links kein Formular zeigt (#294).
app.post('/api/auth/invite-check', notLocal, limitToken, (req, res) => {
  if (!auth.getValidInvite(String(req.body.token || ''))) return res.status(400).json({ error: 'Der Einladungslink ist ungültig, abgelaufen oder bereits verwendet.' });
  res.json({ ok: true });
});

// Registration stays invite-gated: without a valid admin token nobody gets an account.
app.post('/api/auth/register', limitRegister, ah(async (req, res) => {
  const { token, username, email, password } = req.body;
  if (!auth.getValidInvite(token || '')) return res.status(400).json({ error: 'Der Einladungslink ist ungültig, abgelaufen oder bereits verwendet.' });
  // Check before the account exists: otherwise it would be created without a deliverable verify mail.
  if (verifyMode() === 'mail' && !(req.linkBase = baseUrl(req))) return res.status(503).json({ error: NO_BASE_URL });
  // #178: claim synchronously BEFORE the bcrypt await, so parallel requests can't reuse the invite.
  if (!auth.claimInvite(token)) return res.status(400).json({ error: 'Der Einladungslink ist ungültig, abgelaufen oder bereits verwendet.' });
  let user;
  try {
    user = await auth.createUser({ email, password, username: (username || '').trim(), isAdmin: false, emailVerified: verifyMode() === 'auto' });
    auth.consumeInvite(token, user.id);
    audit('invite_used', req, { uid: user.id });
  } catch (e) {
    auth.releaseInvite(token);
    return res.status(400).json({ error: e.message });
  }
  if (verifyMode() === 'auto') return res.json({ ok: true, needsVerification: false, message: 'Konto angelegt. Du kannst dich jetzt anmelden.' });
  if (verifyMode() === 'admin') return res.json({ ok: true, needsVerification: true, message: 'Konto angelegt. Ein Admin muss deine E-Mail-Adresse noch bestätigen, bevor du dich anmelden kannst.' });
  // Account and invite are already used up: a mail failure must not look like a failed registration.
  const sent = await sendVerifyMail(req, user);
  res.json({
    ok: true,
    needsVerification: true,
    message: sent.error
      ? 'Konto angelegt, aber die Bestätigungsmail konnte gerade nicht verschickt werden. Bitte später beim Anmelden „Bestätigungsmail erneut senden“ nutzen.'
      : `Fast geschafft: Wir haben dir eine Bestätigungsmail an ${user.email} geschickt.`,
  });
}));

app.post('/api/auth/verify', notLocal, limitToken, (req, res) => {
  const user = auth.consumeVerifyToken(req.body.token || '');
  if (!user) {
    audit('verify_invalid', req);
    return res.status(400).json({ error: 'Der Bestätigungslink ist ungültig oder abgelaufen. Beim Anmelden kannst du einen neuen anfordern.' });
  }
  audit('verify_ok', req, { uid: user.id });
  res.json({ ok: true, message: 'E-Mail-Adresse bestätigt. Du kannst dich jetzt anmelden.' });
});

app.post('/api/auth/resend-verification', notLocal, limitMail, requireBaseUrl, ah(async (req, res) => {
  const user = auth.findUserByLogin(req.body.login || req.body.email || '');
  // Not awaited: same answer and timing whether or not the account exists, and a hanging SMTP server doesn't block.
  if (user && !auth.isVerified(user) && verifyMode() === 'mail') sendVerifyMail(req, user);
  res.json({ ok: true, message: 'Falls ein unbestätigtes Konto existiert, wurde eine neue Bestätigungsmail verschickt.' });
}));

app.post('/api/auth/login', limitLogin, limitLoginAccount, ah(async (req, res) => {
  const { password, rememberMe } = req.body;
  const user = auth.findUserByLogin(req.body.login || req.body.email || '');
  // TOCTOU (#153): stamp before the slow bcrypt compare; a password change meanwhile voids the result.
  const startedAt = Date.now();
  const hashAtStart = user && user.passwordHash;
  const pwOk = await auth.verifyPassword(user, password); // also runs bcrypt for unknown users (#179)
  const ok = user && pwOk && user.passwordHash === hashAtStart;
  if (!ok) {
    audit('login_fail', req, { login: clip(req.body.login || req.body.email, 64), known: !!user });
    return res.status(401).json({ error: 'Benutzername/E-Mail oder Passwort falsch.' });
  }
  if (!auth.isVerified(user)) {
    audit('login_unverified', req, { uid: user.id });
    return res.status(403).json({ error: verifyMode() === 'mail' ? 'Bitte bestätige zuerst deine E-Mail-Adresse (Link in der Bestätigungsmail).' : 'Dein Konto wartet noch auf die Bestätigung durch einen Admin.', unverified: true });
  }
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: 'Anmeldung fehlgeschlagen.' });
    req.session.userId = user.id;
    req.session.loginAt = startedAt;
    authMw.applyRememberMe(req, !!rememberMe);
    audit('login_ok', req, { uid: user.id, rememberMe: !!rememberMe });
    res.json({ user: auth.toPublicUser(user) });
  });
}));

app.post('/api/auth/logout', (req, res) => {
  const sessionId = req.sessionID;
  req.session.destroy(() => {
    closeSessionSockets(sessionId);
    res.clearCookie('latex_ide_sid');
    res.json({ ok: true });
  });
});

app.get('/api/auth/me', (req, res) => {
  const user = authMw.currentUser(req);
  if (!user) return res.status(401).json({ error: 'Nicht angemeldet.' });
  const flags = { localMode: authMw.LOCAL_MODE, mustChangePassword: authMw.mustChangePassword(user) };
  res.json({ user: { ...auth.toPublicUser(user), ...flags }, features: { pandoc: exporter.pandocAvailable() } });
});

app.post('/api/auth/forgot-password', notLocal, limitMail, requireBaseUrl, ah(async (req, res) => {
  const user = auth.findUserByLogin(req.body.login || req.body.email || '');
  // Always answer the same way, whether or not the account exists -
  // otherwise the endpoint would leak which e-mails/usernames are registered.
  // Admin mode: unapproved accounts get no reset mail (the reset must not bypass approval).
  if (user && (auth.isVerified(user) || verifyMode() !== 'admin')) {
    audit('password_reset_requested', req, { uid: user.id });
    const token = auth.createResetToken(user.id);
    const link = `${req.linkBase}/?reset=${token}`;
    // Not awaited (see resend-verification); sendMailSafe never rejects.
    mailer.sendMailSafe({
      to: user.email,
      subject: 'LaTeX-IDE - Passwort zurücksetzen',
      text: `Zum Zurücksetzen deines Passworts auf diesen Link klicken (gültig 1 Stunde):\n${link}\n\nFalls du das nicht angefordert hast, ignoriere diese Mail.`,
    });
  }
  res.json({ ok: true, message: 'Falls das Konto existiert, wurde ein Link zum Zurücksetzen an die hinterlegte E-Mail-Adresse verschickt.' });
}));

app.post('/api/auth/reset-password', notLocal, limitToken, ah(async (req, res) => {
  const { token, password } = req.body;
  // Check first: a typo must not burn the single-use link.
  try { auth.validatePassword(password); } catch (e) { return res.status(400).json({ error: e.message }); }
  const user = auth.consumeResetToken(token || '');
  if (!user) {
    audit('password_reset_invalid', req);
    return res.status(400).json({ error: 'Der Link ist ungültig oder abgelaufen. Bitte erneut "Passwort vergessen" anfordern.' });
  }
  try {
    // Clicking the mailed link proves the mailbox (mail/auto); in admin mode only an admin may approve.
    if (verifyMode() !== 'admin') user.emailVerified = true;
    await auth.setPassword(user, password); // logs out all other sessions
    closeUserSockets(user.id);
    initialPasswordDone();
    audit('password_reset_done', req, { uid: user.id });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

// --- Admin: invite links (self-registration is invite-gated, no open signup) ---

app.post('/api/admin/invites', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  const token = auth.createInvite(req.user.id);
  audit('admin_invite_created', req);
  const base = baseUrl(req);
  res.json({ token, url: base && `${base}/?invite=${token}` });
});

app.get('/api/admin/invites', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  const invites = auth.listInvites().map((i) => ({
    id: i.tokenHash,
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
    usedAt: i.usedAt || null,
    usedByEmail: i.usedBy ? (auth.findUserById(i.usedBy) || {}).email || '(Konto gelöscht)' : null,
    expired: !i.usedBy && new Date(i.expiresAt).getTime() < Date.now(),
  }));
  res.json({ invites, baseUrl: baseUrl(req) });
});

app.delete('/api/admin/invites/:token', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  auth.revokeInvite(req.params.token) /* id = tokenHash */;
  audit('admin_invite_revoked', req);
  res.json({ ok: true });
});

// --- Admin: accounts ---

app.get('/api/admin/users', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  res.json({ users: auth.listUsers().map((u) => ({ ...auth.toPublicUser(u), verified: auth.isVerified(u) })) });
});

app.post('/api/admin/users/:id/verify', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  if (!auth.markVerified(req.params.id)) return res.status(404).json({ error: 'Konto nicht gefunden.' });
  audit('admin_user_verified', req, { uid: req.params.id });
  res.json({ ok: true });
});

// --- Admin: e-mail (SMTP from the UI overrides .env; the password never leaves the server) ---

function mailState() {
  const c = mailer.getConfig() || {};
  return {
    smtp: { host: c.host || '', port: c.port || '', secure: !!c.secure, user: c.user || '', from: c.from || '', passwordSet: !!c.pass, source: mailer.configSource() },
    smtpConfigured: mailer.isConfigured(),
    verifyMode: verifyMode(),
  };
}

app.get('/api/admin/mail', authMw.requireAuth, authMw.requireAdmin, (req, res) => res.json(mailState()));

app.put('/api/admin/mail', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  const { smtp, verifyMode: mode } = req.body || {};
  if (mode !== undefined && !VERIFY_MODES.includes(mode)) return res.status(400).json({ error: 'Ungültiger Bestätigungsmodus.' });
  const prev = auth.getSettings().smtp;
  let next; // undefined = SMTP unchanged
  if (smtp !== undefined) {
    const host = String((smtp && smtp.host) || '').trim();
    const port = Number(smtp && smtp.port) || 587;
    const user = String((smtp && smtp.user) || '').trim();
    // Stored password only for the same host/port/user, else it would be sent to the new target (#169).
    const sameTarget = !!prev && prev.host === host && Number(prev.port) === port && (prev.user || '') === user;
    if (host && smtp.pass === undefined && prev && prev.pass && !sameTarget) {
      return res.status(400).json({ error: 'Host, Port oder Benutzer geändert: Das SMTP-Passwort muss neu eingegeben werden.' });
    }
    // Empty host = back to .env. Password: undefined keeps the stored one (same target), '' removes it.
    next = host ? {
      host,
      port,
      secure: !!smtp.secure,
      user,
      pass: smtp.pass === undefined ? (sameTarget && prev.pass) || '' : String(smtp.pass),
      from: String(smtp.from || '').trim(),
    } : null;
  }
  // Check everything first, then save (#259): a 400 must not leave half of the request behind.
  const configured = next === undefined ? mailer.isConfigured() : !!(next || process.env.SMTP_HOST);
  if (mode === 'mail' && !configured) return res.status(400).json({ error: 'Bestätigung per Mail braucht einen funktionierenden SMTP-Zugang.' });
  const patch = { ...(next !== undefined && { smtp: next }), ...(mode !== undefined && { verifyMode: mode }) };
  if (Object.keys(patch).length) auth.setSettings(patch);
  if (next !== undefined) mailer.setSmtp(next);
  audit('admin_mail_changed', req, { smtpHost: smtp && clip(smtp.host, 64), smtpUser: smtp && clip(smtp.user, 64), verifyMode: mode });
  res.json(mailState());
});

// --- Admin: resource limits (#158) ---
app.get('/api/admin/limits', authMw.requireAuth, authMw.requireAdmin, (req, res) => res.json({ limits: limits.all() }));

app.put('/api/admin/limits', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  let patch;
  try { patch = limits.validate(req.body && req.body.limits); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const next = { ...auth.getSettings().limits, ...patch };
  auth.setSettings({ limits: next });
  limits.setOverrides(next);
  audit('admin_limits_changed', req, { keys: Object.keys(patch).join(',') });
  res.json({ limits: limits.all() });
});

app.post('/api/admin/mail/test', authMw.requireAuth, authMw.requireAdmin, limitMailTest, ah(async (req, res) => {
  if (!mailer.isConfigured()) return res.status(400).json({ error: 'Kein SMTP-Zugang konfiguriert.' });
  try {
    await mailer.sendMail({ to: req.user.email, subject: 'LaTeX-IDE - Testmail', text: 'Diese Testmail bestätigt, dass der Mailversand funktioniert.' });
  } catch (e) {
    console.error('[mailer] Testmail fehlgeschlagen:', e.message);
    return res.status(502).json({ error: 'Versand fehlgeschlagen (Details im Server-Log).' });
  }
  res.json({ ok: true, to: req.user.email });
}));

// Same as the user's own "Konto löschen", without the password (admin can't delete admins).
app.delete('/api/admin/users/:id', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  const user = auth.findUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'Konto nicht gefunden.' });
  if (user.isAdmin) return res.status(400).json({ error: 'Admin-Konten können nicht gelöscht werden.' });
  removeAccount(user.id);
  audit('admin_user_deleted', req, { uid: user.id });
  res.json({ ok: true });
});

// --- Admin: server updates (like Nextcloud/Immich: banner for admins) ---
// UPDATE_MODE per host: off | notify (banner only, default) | button (admin can request
// the update) | auto (host cron installs nightly). Installing is always done by
// scripts/server-update.sh on the host; "button" only drops a request file it picks up.
const UPDATE_MODE = process.env.UPDATE_MODE || 'notify';
const { UPDATE_REPO } = legal; // env UPDATE_REPO, Standard felix-d-git/LaTeX-IDE
const UPDATE_REQUEST = path.join(HOST_DIR, '.update-request');
const APP_VERSION = require('../package.json').version;
// INSTALL_KIND=windows (set by the Windows installer): no cron/server-update.sh, update = run the new Setup.
const INSTALL_KIND = process.env.INSTALL_KIND || '';
let releaseCache = { at: 0, version: null, url: null };
let releaseFailure = { at: 0, error: null };

async function latestRelease() {
  if (Date.now() - releaseCache.at < 6 * 3600e3) return releaseCache;
  // After a failure (rate limit, no network) don't ask again for 10 minutes (#259).
  if (Date.now() - releaseFailure.at < 10 * 60e3) throw releaseFailure.error;
  try {
    return await fetchRelease();
  } catch (e) {
    releaseFailure = { at: Date.now(), error: e };
    throw e;
  }
}

async function fetchRelease() {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'LatexIDE-Server' };
  if (process.env.UPDATE_TOKEN) headers.Authorization = `Bearer ${process.env.UPDATE_TOKEN}`;
  const r = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, { headers, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`GitHub HTTP ${r.status}`);
  const rel = await r.json();
  releaseCache = { at: Date.now(), version: String(rel.tag_name || '').replace(/^v/, ''), url: rel.html_url };
  return releaseCache;
}

function isNewer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

// Written by scripts/server-update.sh on the host: { state: running|done|failed, from, to, at, log }.
const UPDATE_STATUS = path.join(path.dirname(UPDATE_REQUEST), '.update-status');
function updateStatus() {
  try { return JSON.parse(fs.readFileSync(UPDATE_STATUS, 'utf8')); } catch { return null; }
}

app.get('/api/admin/update', authMw.requireAuth, authMw.requireAdmin, ah(async (req, res) => {
  const base = { current: APP_VERSION, mode: UPDATE_MODE, installKind: INSTALL_KIND, requested: fs.existsSync(UPDATE_REQUEST), status: updateStatus(), securityWarning: auditWarning() };
  // AGPL §13: /source shows a commit, but the checkout has local changes and SOURCE_URL is unset (lib/legal.js).
  // Local mode has no other users to offer the source to.
  if (legal.SOURCE_WARNING && !authMw.LOCAL_MODE) base.sourceWarning = legal.SOURCE_WARNING;
  if (UPDATE_MODE === 'off') return res.json({ ...base, available: false });
  try {
    const rel = await latestRelease();
    const out = { ...base, available: !!rel.version && isNewer(rel.version, APP_VERSION), version: rel.version, url: rel.url };
    if (INSTALL_KIND === 'windows' && rel.version) out.setupUrl = `https://github.com/${UPDATE_REPO}/releases/download/v${rel.version}/LatexIDE-Setup.exe`;
    res.json(out);
  } catch (e) {
    res.json({ ...base, available: false, error: e.message });
  }
}));

app.post('/api/admin/update', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  if (UPDATE_MODE !== 'button') return res.status(400).json({ error: 'Update per Button ist auf diesem Server nicht aktiviert (UPDATE_MODE).' });
  fs.writeFileSync(UPDATE_REQUEST, new Date().toISOString());
  audit('admin_update_requested', req);
  res.json({ ok: true });
});

// Security audit log (#176): last entries, optional ?event= filter, admins only.
app.get('/api/admin/audit', authMw.requireAuth, authMw.requireAdmin, (req, res) => {
  const limit = Math.max(1, Math.min(1000, parseInt(req.query.limit, 10) || 200));
  const event = typeof req.query.event === 'string' && req.query.event ? req.query.event : undefined;
  // Namen statt Kennungen in der Anzeige (#271); gespeichert bleibt die Kennung.
  const userName = (id) => auth.findUserById(id)?.username || `gelöschtes Konto (${String(id).slice(0, 8)})`;
  const entries = auditRecent({ limit, event }).map((e) => (e.user ? { ...e, userName: userName(e.user) } : e));
  res.json({ entries, warning: auditWarning() });
});

// --- MCP endpoint for external AI tools (own Bearer tokens, see lib/mcp.js) ---
// Projects a user can reach (own + shared) as { id, name, shared }; id = stable project id used in MCP tokens.
function mcpProjects(user) {
  const own = projects.listProjects(userProjectsDir(user), user.isAdmin ? ['users'] : []).map((p) => p.root);
  const shared = sharedRootsOf(user.id).filter((r) => fs.existsSync(r));
  return [...own, ...shared].map((r) => ({ id: projectIdOf(r), name: path.basename(r), shared: shared.includes(r) }));
}
// Token vor dem großen Body prüfen (die eigentliche Prüfung macht lib/mcp.js noch einmal).
const mcpTokenFirst = (req, res, next) => {
  const h = req.headers.authorization || '';
  if (auth.findMcpToken(h.startsWith('Bearer ') ? h.slice(7).trim() : '')) return next();
  audit('mcp_auth_fail', req);
  res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'Ungültiger oder widerrufener Token.' });
};
const mcp = createMcp({ searchAllowed, PROJECTS_DIR, version: APP_VERSION, state, mcpProjects, projectIdOf, canAccessRoot, roleOf, runCompile, compileAllowed, broadcast, pathMoved, mustChangePassword: authMw.mustChangePassword, checkSpace: checkRootSpace });
app.post('/mcp', limitMcp, mcpTokenFirst, bigJson, ah(mcp));
app.get('/mcp', (req, res) => res.status(405).set('Allow', 'POST').json({ error: 'Nur POST.' }));

// --- Everything below requires a logged-in user ---
app.use('/api', authMw.requireAuth);
// #176: `..` segments (or an absolute `file`) in query/body fields: log only, the routes still refuse them themselves.
app.use('/api', (req, res, next) => {
  const projectRoute = req.path.startsWith('/projects/');
  for (const src of [req.query, req.body]) {
    for (const [k, v] of Object.entries(src || {})) {
      // A project name of just `..` is a typo (400 from the route), not an attack (#262).
      if (projectRoute && v === '..' && ['name', 'newName', 'oldName'].includes(k)) continue;
      if (typeof v === 'string' && (TRAVERSAL.test(v) || (k === 'file' && path.isAbsolute(v)))) audit('path_traversal_attempt', req, { param: clip(k, 32), value: clip(v) });
    }
  }
  next();
});

// Too little free space on the data volume: reject writes and compiles (#158/#161); deletes stay possible.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'DELETE' || req.method === 'HEAD') return next();
  try { limits.checkFree(PROJECTS_DIR); } catch (e) { return res.status(e.status).json({ error: e.message }); }
  next();
});

// Reviewers may read, compile and comment, viewers read and compile; neither changes the project.
const REVIEWER_BLOCKED = /^\/api\/(collab\/raw|file|tree|main-file|settings|replace|import|history\/label|compile\/clear-cache)(\/|$)/i;
const COMMENT_ROUTES = /^\/api\/comments(\/|$)/i;
const noWriteText = (user, root) => (roleOf(user, root) === 'reviewer' ? 'Du hast in diesem Projekt nur Kommentarrechte.' : 'Du darfst dieses Projekt nur lesen.');
app.use((req, res, next) => {
  const comment = COMMENT_ROUTES.test(req.path);
  // Without req.user no /api route was matched (e.g. /API/…): ends as 404.
  if (!req.user || req.method === 'GET' || req.method === 'HEAD' || !(comment || REVIEWER_BLOCKED.test(req.path))) return next();
  const { root } = windowRoot(req); // errors are answered by the route itself
  if (!root || canWriteRoot(req.user, root) || (comment && roleOf(req.user, root) === 'reviewer')) return next();
  res.status(403).json({ error: noWriteText(req.user, root) });
});

// --- Built-in AI chat: the model runs in the browser (user's own key), tools run here with the
// MCP implementation, rights = user's role in the window's project ∩ the chat mode.
const AI_MODES = { ask: ['read'], suggest: ['read', 'comment'], agent: ['read', 'comment', 'edit', 'create', 'delete', 'move'] };
const AI_CONFIRM = new Set(['create', 'delete', 'move', 'compile']); // only after the user clicked "Ausführen"
const limitAi = authMw.rateLimit('ai', 300, 60 * 1000, (req) => req.user.id);
function aiPerms(req, root) {
  const role = roleOf(req.user, root);
  const wanted = AI_MODES[req.body.mode] ? req.body.mode : 'ask';
  const mode = role === 'viewer' ? 'ask' : role === 'reviewer' && wanted === 'agent' ? 'suggest' : wanted;
  const perms = AI_MODES[mode].concat(mode === 'agent' && req.body.allowCompile === true ? ['compile'] : []);
  return { mode, perms: capPerms(role, perms) };
}
app.post('/api/ai/tools', limitAi, (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { mode, perms } = aiPerms(req, root);
  res.json({ mode, tools: mcp.toolList(perms) });
});
app.post('/api/ai/tool', limitAi, bigJson, ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { perms } = aiPerms(req, root);
  const name = String(req.body.name || '');
  const t = mcp.toolList(perms).find((x) => x.name === name);
  if (!t) return res.json({ isError: true, text: `Werkzeug ${name} ist in diesem Modus nicht erlaubt.` });
  if (AI_CONFIRM.has(t.perm) && name !== 'compile_status' && req.body.confirmed !== true) return res.json({ isError: true, text: `${name} braucht die Bestätigung des Nutzers.` });
  const pid = projectIdOf(root);
  const args = { ...(req.body.arguments && typeof req.body.arguments === 'object' ? req.body.arguments : {}), project: pid };
  const who = req.user.username || req.user.email;
  const a = { user: req.user, perms, projects: { [pid]: perms }, name: `KI-Assistent (${who})`, tracked: { id: `ai:${req.user.id}`, name: `KI-Assistent (${who})`, color: '#8e44ad' } };
  const r = await mcp.callTool(a, { name, arguments: args });
  res.json({ isError: !!r.isError, text: r.content.map((c) => c.text).join('\n') });
}));
// "vor KI: <prompt>" before each agent run: one click back to the state before.
app.post('/api/ai/snapshot', limitAi, (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canWriteRoot(req.user, root)) return res.status(403).json({ error: noWriteText(req.user, root) });
  collab.flushRoot(root);
  const entry = safeSnapshot(root, { trigger: 'ai', label: `vor KI: ${String(req.body.label || '').slice(0, 60)}` });
  res.json({ ok: !!entry, id: entry && entry.id });
});

require('./lib/mcpClientRoutes').register(app, { auth, limitAi, ah, baseUrl }); // #126 MCP-Client

// --- Desktop installers with this server's address built in (also the desktop apps' update source) ---
const desktopAssets = createDesktopAssets({
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..'),
  repo: UPDATE_REPO,
  token: process.env.UPDATE_TOKEN,
  version: APP_VERSION,
});

app.get('/api/desktop/release', ah(async (req, res) => {
  try {
    res.json({ version: APP_VERSION, ...(await desktopAssets.available()) });
  } catch (e) {
    res.json({ version: APP_VERSION, windows: false, macos: false, error: e.message });
  }
}));

app.get('/api/desktop/download/:os', ah(async (req, res) => {
  // Request host as fallback (desktop updates of servers without PUBLIC_URL): a forged Host only
  // poisons the installer the requester downloads himself, nobody else gets that link.
  const base = baseUrl(req) || `${req.protocol}://${req.get('host')}`;
  try {
    await desktopAssets.send(req.params.os, base, res);
  } catch (e) {
    if (res.headersSent) return res.destroy(e);
    res.status(502).json({ error: e.message });
  }
}));

// --- Account (logged in) ---

app.post('/api/auth/change-password', limitPassword, ah(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const hashAtStart = req.user.passwordHash;
  if (!(await auth.verifyPassword(req.user, currentPassword)) || req.user.passwordHash !== hashAtStart) {
    audit('password_change_fail', req);
    return res.status(400).json({ error: 'Aktuelles Passwort ist falsch.' });
  }
  try {
    await auth.setPassword(req.user, newPassword);
    audit('password_changed', req);
    closeUserSockets(req.user.id);
    initialPasswordDone();
    // Every other session is now invalid; keep this one.
    if (req.session && req.session.userId) req.session.loginAt = Date.now();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

// Account incl. all projects in projects/users/<id> (also trash/archive), its watchers and sockets.
// The folder is moved aside first: if that fails (files in use), nothing is deleted
// and the account stays intact instead of ending up half-removed.
function removeAccount(userId) {
  const ownDir = path.resolve(path.join(PROJECTS_DIR, 'users', userId));
  const closeWatchers = () => {
    for (const [root, entry] of watchersByRoot) {
      if (isInside(ownDir, root)) {
        entry.watcher.close();
        watchersByRoot.delete(root);
      }
    }
  };
  collab.closeRoot(ownDir);
  const tmp = path.join(PROJECTS_DIR, 'users', `.deleted-${userId}-${Date.now()}`);
  const moveAside = () => {
    try {
      fs.renameSync(ownDir, tmp);
      return true;
    } catch (e) {
      if (e.code === 'ENOENT') return false; // no projects yet
      throw e;
    }
  };
  let moved;
  try {
    moved = moveAside();
  } catch (e) {
    // Windows: open watcher handles block renaming the folder -> close them and retry once.
    closeWatchers();
    try {
      moved = moveAside();
    } catch (e2) {
      const err = new Error('Konto konnte nicht gelöscht werden, Dateien sind noch in Benutzung. Bitte später erneut versuchen.');
      err.status = 500;
      err.cause = e2;
      throw err;
    }
  }
  closeWatchers();
  closeUserSockets(userId);
  state.purgeUser(userId, ownDir);
  auth.deleteUser(userId);
  if (moved) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    } catch (e) {
      console.error(`[account] Rest von ${userId} nicht löschbar (${tmp}):`, e.message);
    }
  }
}

// Delete own account incl. all projects in projects/users/<id> (also trash/archive).
// The admin owns the top-level projects/ folder and can't delete itself.
app.post('/api/auth/delete-account', limitLogin, ah(async (req, res) => {
  if (req.user.isAdmin) return res.status(400).json({ error: 'Das Admin-Konto kann nicht gelöscht werden.' });
  if (!(await auth.verifyPassword(req.user, req.body.password))) {
    return res.status(400).json({ error: 'Passwort ist falsch.' });
  }
  audit('account_deleted', req);
  removeAccount(req.user.id); // throws (-> error middleware) before deleting anything if files are in use
  req.session.destroy(() => {
    res.clearCookie('latex_ide_sid');
    res.json({ ok: true });
  });
}));

// Desktop app login: the browser (session) mints a token that the local
// desktop server stores and sends as Bearer. A token can't mint further tokens.
app.post('/api/auth/desktop-token', (req, res) => {
  if (!req.session || req.session.userId !== req.user.id) {
    return res.status(403).json({ error: 'Nur aus einer Browser-Anmeldung heraus möglich.' });
  }
  audit('desktop_token_created', req);
  res.json({ token: auth.createApiToken(req.user.id, req.body.label) });
});

app.get('/api/auth/desktop-tokens', (req, res) => {
  res.json({ tokens: auth.listApiTokens(req.user.id) });
});

// MCP tokens: single rights (perms) for all projects or per selected project; shown once, only the hash is stored.
// Creating and changing the rights need the browser session.
// Local mode has no session (everything runs as the one admin) -> allowed without Bearer. `existing`: ids already in the
// token's saved scope stay allowed (project may be unreachable by now) - only new unreachable ids are refused.
function mcpScope(req, existing) {
  const browser = req.session && req.session.userId === req.user.id;
  if (!browser && !(authMw.LOCAL_MODE && !req.headers.authorization)) throw Object.assign(new Error('Nur aus einer Browser-Anmeldung heraus möglich.'), { status: 403 });
  const ids = new Set([...mcpProjects(req.user).map((p) => p.id), ...Object.keys((existing && existing.projects) || {})]);
  const sel = req.body.projects && typeof req.body.projects === 'object' ? req.body.projects : null;
  if (sel) for (const id of Object.keys(sel)) if (!ids.has(id)) throw Object.assign(new Error(`Kein Zugriff auf Projekt ${id}`), { status: 403 });
  return { perms: req.body.perms, projects: sel };
}
// Neuer Token: Standard = ausgewählte Projekte; "alle Projekte" (projects null) nur mit ausdrücklichem allProjects: true.
function newMcpScope(req) {
  if (!req.body.projects && req.body.allProjects !== true) throw Object.assign(new Error('Projekte auswählen oder „Alle Projekte“ ausdrücklich bestätigen.'), { status: 400 });
  return mcpScope(req);
}

app.post('/api/auth/mcp-token', (req, res) => {
  try {
    const token = auth.createMcpToken(req.user.id, { name: req.body.name, ...newMcpScope(req) });
    audit('mcp_token_created', req, { name: clip(req.body.name, 64) });
    res.json({ token, id: auth.listMcpTokens(req.user.id).at(-1).id });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.patch('/api/auth/mcp-tokens/:id', (req, res) => {
  try {
    const existing = auth.listMcpTokens(req.user.id).find((t) => t.id === req.params.id);
    if (!existing || !auth.updateMcpToken(req.user.id, req.params.id, { name: req.body.name, ...mcpScope(req, existing) })) return res.status(404).json({ error: 'Token nicht gefunden.' });
    audit('mcp_token_updated', req, { id: clip(req.params.id, 64) });
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.get('/api/auth/mcp-tokens', (req, res) => {
  res.json({ tokens: auth.listMcpTokens(req.user.id), projects: mcpProjects(req.user) });
});

app.delete('/api/auth/mcp-tokens/:id', (req, res) => {
  auth.revokeMcpToken(req.user.id, req.params.id);
  audit('mcp_token_deleted', req, { id: clip(req.params.id, 64) });
  res.json({ ok: true });
});

app.delete('/api/auth/desktop-tokens/:id', (req, res) => {
  auth.revokeApiToken(req.user.id, req.params.id);
  audit('desktop_token_deleted', req, { id: clip(req.params.id, 64) });
  res.json({ ok: true });
});

// --- Sharing (of the active project) ---

// E-Mail only for managers and the requester's own entry (#170); hideId = never (just-added target).
function shareInfo(root, user, hideId) {
  const key = path.resolve(root);
  const canManage = canManageRoot(user, root);
  const toMember = (id) => {
    const u = auth.findUserById(id);
    if (!u) return null;
    const m = { id: u.id, username: auth.toPublicUser(u).username };
    if ((canManage && id !== hideId) || id === user.id) m.email = u.email;
    return m;
  };
  return {
    canManage,
    myRole: roleOf(user, root),
    owner: toMember(ownerIdOf(root)),
    members: state
      .getShares(key)
      .map((id) => toMember(id) && { ...toMember(id), role: state.getRole(key, id) })
      .filter(Boolean),
    links: canManage ? state.getShareLinksPublic(key) : {},
  };
}

const { SHARE_ROLES } = state;

function requireManagedRoot(req, res) {
  const root = requireRoot(req, res);
  if (!root) return null;
  if (!canManageRoot(req.user, root)) {
    res.status(403).json({ error: 'Nur der Eigentümer kann das Projekt teilen.' });
    return null;
  }
  return root;
}

app.get('/api/share', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  res.json(shareInfo(root, req.user));
});

app.post('/api/share', limitShare, (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canManageRoot(req.user, root)) return res.status(403).json({ error: 'Nur der Eigentümer kann das Projekt teilen.' });
  const role = req.body.role || 'editor';
  if (!SHARE_ROLES.includes(role)) return res.status(400).json({ error: 'Ungültige Rolle.' });
  const target = auth.findUserByLogin(req.body.login || '');
  if (!target || !auth.isVerified(target)) return res.status(404).json({ error: 'Kein bestätigtes Konto mit diesem Benutzernamen / dieser E-Mail.' });
  if (canManageRoot(target, root)) return res.status(400).json({ error: 'Diese Person hat bereits Zugriff.' });
  const key = path.resolve(root);
  const ids = state.getShares(key);
  if (!ids.includes(target.id)) state.setShares(key, [...ids, target.id]);
  state.setRole(key, target.id, role);
  broadcast(key, { type: 'roleChanged', role }, target.id);
  audit('share_added', req, { pid: projectIdOf(root), target: target.id, role });
  res.json(shareInfo(root, req.user, target.id));
});

app.post('/api/share/role', (req, res) => {
  const root = requireManagedRoot(req, res);
  if (!root) return;
  const key = path.resolve(root);
  if (!SHARE_ROLES.includes(req.body.role) || !state.getShares(key).includes(req.body.userId)) {
    return res.status(400).json({ error: 'Ungültige Rolle oder kein Mitglied.' });
  }
  state.setRole(key, req.body.userId, req.body.role);
  broadcast(key, { type: 'roleChanged', role: req.body.role }, req.body.userId);
  audit('share_role', req, { pid: projectIdOf(root), target: req.body.userId, role: req.body.role });
  res.json(shareInfo(root, req.user));
});

// Share link per role (edit/view links). Whoever opens it
// while logged in becomes a member; the owner can revoke it any time.
app.post('/api/share/link', (req, res) => {
  const root = requireManagedRoot(req, res);
  if (!root) return;
  if (!SHARE_ROLES.includes(req.body.role)) return res.status(400).json({ error: 'Ungültige Rolle.' });
  const maxUses = Math.max(0, Math.min(1000, parseInt(req.body.maxUses, 10) || 0));
  // Expiry in days (default 30, max 365); the plaintext token is returned only here (#182).
  const days = Math.min(365, Number(req.body.expiresInDays) > 0 ? Number(req.body.expiresInDays) : 30);
  const expiresAt = new Date(Date.now() + days * 86400000).toISOString();
  const token = crypto.randomBytes(24).toString('base64url');
  state.setShareLink(path.resolve(root), req.body.role, { tokenHash: state.hashShareToken(token), maxUses, uses: 0, expiresAt });
  audit('share_link_created', req, { pid: projectIdOf(root), role: req.body.role, maxUses, expiresAt });
  res.json({ ...shareInfo(root, req.user), newLink: { role: req.body.role, token } });
});

app.delete('/api/share/link/:role', (req, res) => {
  const root = requireManagedRoot(req, res);
  if (!root) return;
  state.setShareLink(path.resolve(root), req.params.role, null);
  audit('share_link_revoked', req, { pid: projectIdOf(root), role: req.params.role });
  res.json(shareInfo(root, req.user));
});

app.post('/api/share/join', limitToken, (req, res) => {
  const link = typeof req.body.token === 'string' && state.findShareLink(req.body.token);
  if (!link || !fs.existsSync(link.root) || isParked(link.root)) {
    audit('share_join_invalid', req);
    return res.status(404).json({ error: 'Link ungültig oder zurückgezogen.' });
  }
  if (!auth.isVerified(req.user)) return res.status(403).json({ error: 'Bitte zuerst die E-Mail-Adresse bestätigen.' });
  if (!canManageRoot(req.user, link.root)) {
    const ids = state.getShares(link.root);
    // An existing member keeps the role they have; the link only adds new people.
    if (!ids.includes(req.user.id)) {
      state.setShares(link.root, [...ids, req.user.id]);
      state.setRole(link.root, req.user.id, link.role);
      state.useShareLink(link.root, link.role);
      audit('share_joined', req, { pid: projectIdOf(link.root), role: link.role });
    }
  }
  res.json({ projectId: projectIdOf(link.root) });
});

// Owner removes a member, or a member leaves (userId = self).
app.delete('/api/share/:userId', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canManageRoot(req.user, root) && req.params.userId !== req.user.id) {
    return res.status(403).json({ error: 'Nur der Eigentümer kann Mitglieder entfernen.' });
  }
  const key = path.resolve(root);
  state.setShares(key, state.getShares(key).filter((id) => id !== req.params.userId));
  state.setRole(key, req.params.userId, 'editor');
  audit('share_removed', req, { pid: projectIdOf(root), target: req.params.userId });
  kickRoot(key, req.params.userId);
  if (req.params.userId === req.user.id) return res.json({ ok: true });
  res.json(shareInfo(root, req.user));
});

// --- Collab ---

// Identity of a file's Y.Doc - client keys its offline cache (IndexedDB) by it.
app.get('/api/collab/epoch', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    if (!isTextFile(req.query.path || '')) return res.status(400).json({ error: 'Keine Textdatei.' });
    safeResolve(root, req.query.path);
    res.json({ projectId: projectIdOf(root), epoch: collab.getEpoch(root, req.query.path), maxPayload: collab.WS_MAX_PAYLOAD });
  } catch (e) {
    res.status(e.notUtf8 ? 415 : 404).json({ error: e.message, notUtf8: !!e.notUtf8 });
  }
});

// sha1 of one file, recomputed only when size/mtime/ctime changed since the last manifest.
const manifestCache = new Map(); // abs path -> { size, mtimeMs, ctimeMs, sha1 }
function fileSha1(abs) {
  const st = fs.statSync(abs);
  const c = manifestCache.get(abs);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs && c.ctimeMs === st.ctimeMs) return { size: st.size, sha1: c.sha1 };
  const buf = fs.readFileSync(abs);
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  manifestCache.set(abs, { size: buf.length, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, sha1 });
  return { size: buf.length, sha1 };
}

// File list with hashes for the desktop app's local compile mirror.
app.get('/api/collab/manifest', (req, res) => {
  const root = requireSyncRoot(req, res);
  if (!root) return;
  collab.flushRoot(root);
  const files = [];
  const seen = new Set();
  const walk = (rel) => {
    for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (isIgnored(d.name)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(r);
      else if (d.isFile()) {
        const abs = path.join(root, r);
        seen.add(abs);
        files.push({ path: r, ...fileSha1(abs) });
      }
    }
  };
  walk('');
  for (const k of manifestCache.keys()) if (k.startsWith(root + path.sep) && !seen.has(k)) manifestCache.delete(k);
  res.json({
    projectId: projectIdOf(root),
    mainFile: mainFileOf(root),
    settings: state.getProjectSettings(root),
    files,
  });
});

// Projects the user owns = what the desktop app keeps as offline copy.
app.get('/api/collab/owned', (req, res) => {
  const dir = userProjectsDir(req.user);
  const list = projects
    .listProjects(dir, req.user.isAdmin ? ['users'] : [])
    .map((p) => ({ name: p.name, projectId: projectIdOf(path.join(dir, p.name)) }));
  res.json({ projects: list });
});

// Optional ?base=<sha1 from the manifest | 'none'>: the sync run only overwrites/deletes what it last saw
// (live edits of collaborators during the run are not lost). Without base: old behaviour.
function checkSyncBase(req, root, abs) {
  const base = req.query.base ?? req.get('if-match')?.replace(/^"|"$/g, ''); // If-Match = same value as ?base
  if (base === undefined) return true;
  collab.flushRoot(root); // live edits are on disk before comparing
  let cur = 'none';
  try {
    if (fs.statSync(abs).isFile()) cur = fileSha1(abs).sha1;
  } catch {}
  return base === cur;
}

// Desktop sync upload/delete of one file (bytes as body) in an owned project.
app.put('/api/collab/raw', express.raw({ type: () => true, limit: '200mb' }), (req, res) => {
  const root = requireSyncRoot(req, res);
  if (!root) return;
  try {
    const rel = String(req.query.path || '');
    const abs = assertUserPath(root, rel);
    if (!checkSyncBase(req, root, abs)) return res.status(409).json({ error: 'Die Datei wurde inzwischen geändert.', conflict: true });
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    checkRootSpace(root, buf.length - fileSize(abs));
    collab.flushRoot(root); // a deliberate overwrite replaces the saved state, it is not merged
    if (isTextFile(rel)) state.markSelfWrite(abs, buf);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    if (isTextFile(rel)) collab.applyExternalText(root, rel, decodeText(buf));
    safeSnapshot(root, { trigger: 'autosave' });
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.delete('/api/collab/raw', (req, res) => {
  const root = requireSyncRoot(req, res);
  if (!root) return;
  try {
    assertUserPath(root, String(req.query.path || ''));
    collab.flushRoot(root);
    if (!checkSyncBase(req, root, safeResolve(root, String(req.query.path || '')))) return res.status(409).json({ error: 'Die Datei wurde inzwischen geändert.', conflict: true });
    treeOps.trashPath(root, req.query.path);
    collab.onPathMoved(root, req.query.path, null);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// --- Add files: from another project / from an external URL ---

// Other projects this user may read, addressed by projectIdOf().
function importSourceRoot(req, id) {
  const r = path.resolve(PROJECTS_DIR, String(id || ''));
  if (!isInside(PROJECTS_DIR, r) || r === path.resolve(PROJECTS_DIR) || !fs.existsSync(r) || !canAccessRoot(req.user, r)) return null;
  return r;
}

app.get('/api/import/projects', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const own = projects.listProjects(userProjectsDir(req.user), req.user.isAdmin ? ['users'] : []).map((p) => p.root);
  const roots = [...own, ...sharedRootsOf(req.user.id)]
    .map((r) => path.resolve(r))
    .filter((r) => r !== path.resolve(root) && importSourceRoot(req, projectIdOf(r)));
  res.json({ projects: roots.map((r) => ({ id: projectIdOf(r), name: path.basename(r) })) });
});

app.get('/api/import/files', (req, res) => {
  const src = importSourceRoot(req, req.query.project);
  if (!src) return res.status(404).json({ error: 'Projekt nicht gefunden.' });
  const files = [];
  const walk = (nodes) => nodes.forEach((n) => (n.type === 'dir' ? walk(n.children) : files.push(n.path)));
  walk(buildTree(src));
  res.json({ files });
});

app.post('/api/import/project-file', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const src = importSourceRoot(req, req.body.project);
  if (!src) return res.status(404).json({ error: 'Projekt nicht gefunden.' });
  try {
    collab.flushRoot(src);
    const data = fs.readFileSync(safeResolve(src, req.body.path));
    const name = req.body.name || path.posix.basename(req.body.path);
    checkRootSpace(root, data.length);
    res.json({ path: treeOps.uploadFile(root, req.body.dir, name, data.toString('base64')) });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

// File name derived from the URL: invalid characters replaced, extension from the content type when the URL has none.
const EXT_BY_TYPE = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/svg+xml': '.svg', 'image/webp': '.webp', 'text/plain': '.txt', 'application/x-bibtex': '.bib' };
function nameFromUrl(finalUrl, headers = {}) {
  let last = '';
  try {
    last = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || '');
  } catch {
    last = '';
  }
  let name = last.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').trim().slice(0, 120) || 'download';
  const ext = EXT_BY_TYPE[String(headers['content-type'] || '').split(';')[0].trim().toLowerCase()];
  if (ext && !path.extname(name)) name += ext;
  return name;
}

app.post('/api/import/url', limitImport, ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    const { data, finalUrl, headers } = await fetchUrl(req.body.url);
    const name = String(req.body.name || '').trim() || nameFromUrl(finalUrl, headers);
    checkRootSpace(root, data.length);
    res.json({ path: treeOps.uploadFile(root, req.body.dir, name, data.toString('base64')) });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
}));

// Literatur: DOI → BibTeX (doi.org Content-Negotiation) und Zotero-Bibliothek als .bib.
// replace: Zotero-Refresh überschreibt die Datei, DOI hängt an.
function appendOrUpload(root, dir, name, text, replace = false) {
  if (!/\.bib$/i.test(name)) throw new Error('Zieldatei muss auf .bib enden.');
  const rel = path.posix.join(String(dir || ''), name);
  const abs = safeResolve(root, rel);
  if (fs.existsSync(abs)) {
    // Bestehende .bib ergänzen, auch wenn sie gerade live bearbeitet wird.
    collab.flushRoot(root);
    const relPath = path.relative(root, abs).split(path.sep).join('/');
    const old = replace ? '' : decodeText(fs.readFileSync(abs));
    if (old === null) throw new Error(NOT_UTF8_MSG);
    const content = replace ? text : old.replace(/\s*$/, '\n\n') + text;
    checkRootSpace(root, Buffer.byteLength(content) - fileSize(abs));
    safeSnapshot(root, { trigger: 'import', label: `Vor Literatur-Import: ${relPath}` });
    state.markSelfWrite(abs, content);
    fs.writeFileSync(abs, content, 'utf8');
    collab.applyExternalText(root, relPath, content);
    return relPath;
  }
  checkRootSpace(root, Buffer.byteLength(text));
  return treeOps.uploadFile(root, dir, name, Buffer.from(text).toString('base64'));
}

app.post('/api/import/doi', limitImport, ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const doi = String(req.body.doi || '').trim().replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:)/i, '');
  if (!/^10\.\d{4,9}\/\S+$/.test(doi)) return res.status(400).json({ error: 'Keine gültige DOI (Form 10.xxxx/…).' });
  try {
    const { data } = await fetchUrl('https://doi.org/' + encodeURI(doi), { Accept: 'application/x-bibtex; charset=utf-8' });
    const bib = data.toString('utf8').trim();
    if (!bib.startsWith('@')) throw new Error('doi.org lieferte kein BibTeX.');
    res.json({ path: appendOrUpload(root, req.body.dir, req.body.name || 'references.bib', bib + '\n') });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
}));

app.get('/api/zotero', (req, res) => {
  const z = req.user.zotero;
  res.json(z ? { libraryType: z.libraryType, libraryId: z.libraryId, hasKey: !!z.apiKey } : {});
});

app.post('/api/zotero', (req, res) => {
  const { libraryType, libraryId, apiKey } = req.body || {};
  if (!libraryId) {
    auth.setZotero(req.user.id, null);
    return res.json({});
  }
  if (!/^\d+$/.test(String(libraryId))) return res.status(400).json({ error: 'Library-ID muss eine Zahl sein.' });
  const key = apiKey || (req.user.zotero && req.user.zotero.apiKey) || '';
  if (key && !/^[A-Za-z0-9]{8,64}$/.test(key)) return res.status(400).json({ error: 'API-Key hat ein ungültiges Format.' });
  auth.setZotero(req.user.id, { libraryType: libraryType === 'group' ? 'group' : 'user', libraryId: String(libraryId), apiKey: key });
  res.json({ ok: true });
});

// Eigenes Wörterbuch je Konto (statt je Browser). Ganze Liste ersetzen; der Client führt zusammen.
app.get('/api/dictionary', (req, res) => res.json({ words: req.user.dictionary || [] }));
app.post('/api/dictionary', bigJson, (req, res) => {
  const { words } = req.body;
  if (!Array.isArray(words) || words.length > 20000 || words.some((w) => typeof w !== 'string' || !w || w.length > 100 || /\s/.test(w))) {
    return res.status(400).json({ error: 'Ungültiges Wörterbuch.' });
  }
  auth.setDictionary(req.user.id, [...new Set(words)].sort());
  res.json({ ok: true });
});

app.post('/api/import/zotero', limitImport, ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const z = req.user.zotero;
  if (!z) return res.status(400).json({ error: 'Zuerst unter Einstellungen ▸ Literatur den Zotero-Zugang eintragen.' });
  const format = req.body.format === 'biblatex' ? 'biblatex' : 'bibtex';
  const name = String(req.body.name || 'zotero.bib').trim();
  if (!/\.bib$/i.test(name)) return res.status(400).json({ error: 'Dateiname muss auf .bib enden.' });
  const base = `https://api.zotero.org/${z.libraryType === 'group' ? 'groups' : 'users'}/${z.libraryId}/items/top?format=${format}&limit=100`;
  const headers = { 'Zotero-API-Version': '3', ...(z.apiKey ? { 'Zotero-API-Key': z.apiKey } : {}) };
  try {
    const parts = [];
    // ponytail: max. 50 Seiten à 100 Einträge; größere Bibliotheken über Collections aufteilen.
    for (let start = 0, total = 1; start < total && start < 5000; start += 100) {
      const { data, headers: h } = await fetchUrl(`${base}&start=${start}`, headers);
      total = Number(h['total-results']) || 0;
      if (total > 5000) throw new Error(`Die Bibliothek hat ${total} Einträge (Limit 5000). Bitte über eine Collection aufteilen.`);
      parts.push(data.toString('utf8').trim());
      const backoff = Number(h.backoff) || 0;
      if (backoff && start + 100 < total) {
        if (backoff > 30) throw new Error(`Zotero bittet um ${backoff} s Pause, bitte später erneut importieren.`);
        await new Promise((r) => setTimeout(r, backoff * 1000));
      }
    }
    // Refresh aus einem anderen Ordner: die eine vorhandene Datei ersetzen statt eine zweite anzulegen.
    let dir = req.body.dir;
    if (!fs.existsSync(safeResolve(root, path.posix.join(String(dir || ''), name)))) {
      const hits = findByName(root, name);
      if (hits.length === 1) dir = path.posix.dirname(hits[0]);
    }
    res.json({ path: appendOrUpload(root, dir, name, parts.filter(Boolean).join('\n\n') + '\n', true) });
  } catch (e) {
    res.status(e.status || 400).json({ error: `Zotero: ${e.message}` });
  }
}));

// Grammatik über einen selbst betriebenen LanguageTool-Server (LANGUAGETOOL_URL).
app.get('/api/languagetool', (req, res) => res.json({ enabled: !!process.env.LANGUAGETOOL_URL }));

app.post('/api/languagetool', bigJson, ah(async (req, res) => {
  const ltUrl = process.env.LANGUAGETOOL_URL;
  if (!ltUrl) return res.status(501).json({ error: 'LanguageTool ist auf diesem Server nicht eingerichtet.' });
  const data = String(req.body.data || '');
  if (data.length > 1_000_000) return res.status(413).json({ error: 'Text zu lang.' });
  const language = /^[a-z]{2}(-[A-Z]{2})?$/.test(req.body.language) ? req.body.language : 'auto';
  try {
    const r = await fetch(ltUrl.replace(/\/+$/, '') + '/v2/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data, language }),
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) throw new Error(`LanguageTool antwortet mit ${r.status}.`);
    res.json({ matches: (await r.json()).matches || [] });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
}));

// --- Projects ---

// Lists never carry absolute server paths: clients address projects by projectId.
const idOrNull = (root) => (root ? projectIdOf(root) : null);
const publicEntry = ({ root, ...p }) => ({ ...p, id: projectIdOf(root) });
// #256: den absoluten Pfad erfährt nur der lokale Modus, Clients adressieren per projectId.
const projectRef = (root) => ({ projectId: projectIdOf(root), ...(authMw.LOCAL_MODE && { root }) });

app.get('/api/projects/list', (req, res) => {
  const projectsDir = userProjectsDir(req.user);
  res.json({
    activeProjectId: idOrNull(state.getActiveRoot(req.user.id)),
    recentProjects: state.getRecentRoots(req.user.id).filter((r) => fs.existsSync(r)).map(projectIdOf),
    localProjects: projects.listProjects(projectsDir, req.user.isAdmin ? ['users'] : []).map(publicEntry),
    sharedProjects: sharedRootsOf(req.user.id)
      .filter((root) => fs.existsSync(root))
      .map((root) => {
        const owner = auth.findUserById(ownerIdOf(root));
        return { name: path.basename(root), id: projectIdOf(root), owner: owner ? auth.toPublicUser(owner).username : '?', lastModified: projects.getLastModified(root) };
      }),
    trashedProjects: projects.listTrash(projectsDir).map(publicEntry),
    archivedProjects: projects.listArchived(projectsDir).map(publicEntry),
    labels: state.getLabels(req.user.id),
    labelColors: state.LABEL_COLORS,
  });
});

// name comes from the URL (dashboard row), so resolve it the same way
// safeResolve() guards file paths against escaping the project root.
function resolveProjectRoot(projectsDir, name) {
  const root = path.resolve(path.join(projectsDir, name || ''));
  const projectsDirResolved = path.resolve(projectsDir);
  if (root !== projectsDirResolved && !root.startsWith(projectsDirResolved + path.sep)) {
    throw new Error('Ungültiger Projektname.');
  }
  return root;
}

app.post('/api/projects/open', (req, res) => {
  const root = req.body.projectId ? importSourceRoot(req, req.body.projectId) || '' : req.body.root ? path.resolve(String(req.body.root)) : '';
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return res.status(400).json({ error: 'Ordner nicht gefunden.' });
  }
  // Non-admin users may only activate a project inside their own folder or
  // one shared with them - otherwise they could type any local path (e.g.
  // the admin's thesis folder) into the "open folder" dialog and read it.
  if (!canAccessRoot(req.user, root)) {
    return res.status(403).json({ error: 'Kein Zugriff auf diesen Ordner.' });
  }
  const previousRoot = state.getActiveRoot(req.user.id);
  state.setActiveRoot(req.user.id, root);
  if (previousRoot && previousRoot !== root) releaseWatcher(previousRoot);
  if (previousRoot !== root) ensureWatcher(root);
  const main = mainFileOf(root);
  if (main) state.setMainFile(root, main);
  // Startdatei beim Öffnen: flachste main.tex, sonst erste .tex (nicht die gespeicherte Hauptdatei).
  const startFile = pickStartFile(root);
  res.json({ projectName: path.basename(root), mainFile: main, startFile, projectId: projectIdOf(root), role: roleOf(req.user, root) });
});

app.post('/api/projects/create', (req, res) => {
  try {
    const projectsDir = userProjectsDir(req.user);
    checkSpace(req.user, 1024); // main.tex template
    const root = projects.createProject(projectsDir, req.body.name || '');
    projectFresh(req, projectsDir, root);
    res.json(projectRef(root));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.post('/api/projects/rename', (req, res) => {
  const { oldName, newName } = req.body;
  const projectsDir = userProjectsDir(req.user);
  const root = path.resolve(path.join(projectsDir, oldName || ''));
  try {
    // Save first, send editors away only once the (synchronous) move worked.
    saveOpenDocs(root);
    const newRoot = projects.renameProject(projectsDir, oldName, newName);
    collab.closeRoot(root);
    projectMoved(req, projectsDir, root, path.resolve(newRoot));
    res.json(projectRef(newRoot));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Pro Nutzerordner nacheinander: sonst bestehen parallele Kopien alle dieselbe Kontingentprüfung.
const copyQueue = new Map(); // projectsDir -> Ende der letzten Kopie
app.post('/api/projects/copy', ah(async (req, res) => {
  try {
    const projectsDir = userProjectsDir(req.user);
    const run = (copyQueue.get(projectsDir) || Promise.resolve()).then(async () => {
      const src = projects.childOf(projectsDir, req.body.name); // validated before anything walks the path (#283)
      collab.flushRoot(src); // live edits into the copy
      checkSpace(req.user, limits.dirSize(src)); // upper bound (copy skips history)
      const root = await projects.copyProject(projectsDir, req.body.name, req.body.newName);
      projectFresh(req, projectsDir, root);
      state.copyRoot(path.join(projectsDir, req.body.name), root);
      return root;
    });
    copyQueue.set(projectsDir, run.catch(() => {}));
    res.json(projectRef(await run));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
}));

app.post('/api/projects/archive', (req, res) => {
  const { name } = req.body;
  const projectsDir = userProjectsDir(req.user);
  const root = path.resolve(path.join(projectsDir, name || ''));
  try {
    saveOpenDocs(root);
    const dest = projects.archiveProject(projectsDir, name);
    collab.closeRoot(root);
    projectMoved(req, projectsDir, root, path.resolve(dest));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/projects/unarchive', (req, res) => {
  try {
    const projectsDir = userProjectsDir(req.user);
    const root = projects.unarchiveProject(projectsDir, req.body.name);
    projectMoved(req, projectsDir, path.resolve(projectsDir, projects.ARCHIVE_DIRNAME, req.body.name), path.resolve(root));
    res.json(projectRef(root));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Neues Projekt aus .zip (Body = rohe Zip-Bytes, ?name=<Dateiname>). Limits/Zip-Slip: lib/unzip.js.
const zipBody = (req, res, next) => express.raw({ type: () => true, limit: limits.get('zipLimitMb') * limits.MB })(req, res, next);
app.post('/api/projects/upload-zip', zipBody, (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Keine Zip-Datei empfangen.' });
  try {
    const projectsDir = userProjectsDir(req.user);
    const root = projects.importZip(projectsDir, String(req.query.name || ''), req.body, (total) => checkSpace(req.user, total));
    projectFresh(req, projectsDir, root);
    res.json(projectRef(root));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

// Mehrere Projekte als ein Zip, je ein Ordner pro Projekt. ?items=<JSON-Array>: eigene = Ordnername,
// geteilte = Root-Pfad (nur wenn mit dem Nutzer geteilt).
app.get('/api/projects/download/zip', (req, res) => {
  let items;
  try {
    items = JSON.parse(String(req.query.items || '[]'));
    if (!Array.isArray(items) || !items.length || items.some((i) => typeof i !== 'string')) throw new Error();
  } catch (e) {
    return res.status(400).json({ error: 'Ungültige Auswahl.' });
  }
  const dir = userProjectsDir(req.user);
  const shared = sharedRootsOf(req.user.id).map((r) => path.resolve(r));
  const list = [];
  try {
    for (const it of items) {
      const sharedRoot = path.resolve(PROJECTS_DIR, it); // projectId (or legacy absolute root) of a shared project
      const root = shared.includes(sharedRoot) ? sharedRoot : path.isAbsolute(it) ? path.resolve(it) : resolveProjectRoot(dir, it);
      if (path.isAbsolute(it) ? !shared.includes(root) : root === path.resolve(dir)) throw new Error('Ungültiger Projektname.');
      if (!fs.existsSync(root)) throw new Error('Projekt nicht gefunden.');
      list.push(root);
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="projekte.zip"');
  setUserContentHeaders(res, 'application/zip');
  const archive = new ZipArchive({ zlib: { level: 9 } });
  pipeZip(archive, res);
  const used = new Set();
  for (const root of list) {
    collab.flushRoot(root);
    let folder = path.basename(root);
    for (let i = 2; used.has(folder); i++) folder = `${path.basename(root)}_${i}`;
    used.add(folder);
    archive.directory(root, folder, (entry) => (entry.name.split('/').some((p) => isIgnored(p)) ? false : entry));
  }
  archive.finalize();
});

// --- Labels (pro Nutzer privat) ---

function labelFields(body, partial) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name || name.length > 40) throw new Error('Labelname: 1-40 Zeichen.');
    out.name = name;
  }
  if (!partial || body.color !== undefined) {
    if (!state.LABEL_COLORS.includes(body.color)) throw new Error('Ungültige Farbe.');
    out.color = body.color;
  }
  return out;
}

// Je Nutzer jeder Name nur einmal, ohne Groß-/Kleinschreibung (Randleerzeichen entfernt labelFields, #271).
function assertLabelNameFree(userId, name, id) {
  const key = (n) => String(n).trim().normalize('NFC').toLowerCase();
  const { labels } = state.getLabels(userId);
  const own = labels.find((l) => l.id === id);
  if (own && key(own.name) === key(name)) return; // Bestandsdubletten bleiben änderbar (z. B. Farbe)
  if (labels.some((l) => l.id !== id && key(l.name) === key(name))) throw new Error(`Ein Label „${name}“ gibt es schon.`);
}

app.post('/api/labels', (req, res) => {
  try {
    const f = labelFields(req.body, false);
    assertLabelNameFree(req.user.id, f.name);
    res.json(state.addLabel(req.user.id, f.name, f.color));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/labels/:id', (req, res) => {
  try {
    const f = labelFields(req.body, true);
    if (f.name !== undefined) assertLabelNameFree(req.user.id, f.name, req.params.id);
    const l = state.updateLabel(req.user.id, req.params.id, f);
    if (!l) return res.status(404).json({ error: 'Label nicht gefunden.' });
    res.json(l);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/labels/:id', (req, res) => {
  state.deleteLabel(req.user.id, req.params.id);
  res.json({ ok: true });
});

app.post('/api/labels/assign', (req, res) => {
  const { keys, labelId, on } = req.body;
  if (!Array.isArray(keys) || keys.length > 1000 || keys.some((k) => typeof k !== 'string')) {
    return res.status(400).json({ error: 'Ungültige Auswahl.' });
  }
  if (!state.assignLabel(req.user.id, keys, String(labelId), !!on)) return res.status(404).json({ error: 'Label nicht gefunden.' });
  res.json(state.getLabels(req.user.id));
});

app.get('/api/projects/:name/download/zip', (req, res) => {
  let root;
  try {
    root = resolveProjectRoot(userProjectsDir(req.user), req.params.name);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!fs.existsSync(root)) return res.status(404).json({ error: 'Projekt nicht gefunden.' });
  collab.flushRoot(root);
  res.attachment(`${req.params.name}.zip`); // RFC 5987 filename*: names outside Latin-1 no longer make setHeader throw
  setUserContentHeaders(res, 'application/zip');
  const archive = new ZipArchive({ zlib: { level: 9 } });
  pipeZip(archive, res);
  archive.directory(root, false, (entry) => {
    const parts = entry.name.split('/');
    return parts.some((p) => isIgnored(p)) ? false : entry;
  });
  archive.finalize();
});

app.get('/api/projects/:name/download/pdf', (req, res) => {
  let root;
  try {
    root = resolveProjectRoot(userProjectsDir(req.user), req.params.name);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!fs.existsSync(root)) return res.status(404).json({ error: 'Projekt nicht gefunden.' });
  const main = mainFileOf(root);
  if (!main) return res.status(404).json({ error: 'Keine .tex-Hauptdatei gefunden.' });
  const pdfAbs = path.join(root, outRelFor(root, req.user.id), pdfNameFor(main));
  if (!fs.existsSync(pdfAbs)) return res.status(404).json({ error: 'Noch kein PDF für dieses Projekt kompiliert.' });
  collab.flushRoot(root);
  res.attachment(`${req.params.name}${pdfStatus(root, pdfAbs, main).stale ? '-veraltet' : ''}.pdf`);
  setUserContentHeaders(res, 'application/pdf');
  streamFile(res, pdfAbs);
});

app.post('/api/projects/trash', (req, res) => {
  const { name, from } = req.body;
  const projectsDir = userProjectsDir(req.user);
  // An archived project can't be open; it may share its name with an active one.
  if (from === 'archive') {
    try {
      const dest = projects.trashArchivedProject(projectsDir, name);
      projectMoved(req, projectsDir, path.resolve(projectsDir, projects.ARCHIVE_DIRNAME, name), path.resolve(dest));
      return res.json({ ok: true });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }
  const root = path.resolve(path.join(projectsDir, name || ''));
  try {
    saveOpenDocs(root);
    const dest = projects.trashProject(projectsDir, name);
    collab.closeRoot(root);
    projectMoved(req, projectsDir, root, path.resolve(dest));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/projects/restore', (req, res) => {
  try {
    const projectsDir = userProjectsDir(req.user);
    const root = projects.restoreProject(projectsDir, req.body.name);
    projectMoved(req, projectsDir, path.resolve(projectsDir, projects.TRASH_DIRNAME, req.body.name), path.resolve(root));
    res.json(projectRef(root));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/projects/trash/:name', (req, res) => {
  try {
    const projectsDir = userProjectsDir(req.user);
    projects.deleteProjectPermanently(projectsDir, req.params.name);
    projectFresh(req, projectsDir, path.resolve(projectsDir, projects.TRASH_DIRNAME, req.params.name));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// --- File tree / content ---

app.get('/api/tree', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  res.json({ tree: buildTree(root), mainFile: mainFileOf(root), projectId: projectIdOf(root) });
});

// Larger files would block memory/event loop as JSON; download and /api/raw stream them.
const MAX_FILE_JSON = 20 * 1024 * 1024;

app.get('/api/file', async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    const abs = safeResolve(root, req.query.path);
    collab.flushRoot(root);
    if ((await fs.promises.stat(abs)).size > MAX_FILE_JSON) {
      return res.status(413).json({ error: 'Die Datei ist zu groß zum Anzeigen (max. 20 MB). Bitte herunterladen.' });
    }
    const buf = await fs.promises.readFile(abs);
    if (isTextFile(req.query.path)) {
      const text = decodeText(buf);
      if (text !== null) return res.json({ path: req.query.path, content: text, binary: false });
      // Read-only view of a Latin-1 file; editing needs "Nach UTF-8 umwandeln".
      res.json({ path: req.query.path, content: new TextDecoder('windows-1252').decode(buf), binary: false, notUtf8: true });
    } else {
      res.json({ path: req.query.path, content: buf.toString('base64'), binary: true });
    }
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

app.post('/api/tree/folder', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    const relPath = treeOps.createFolder(root, req.body.path);
    res.json({ ok: true, path: relPath });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/tree/file', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    const relPath = treeOps.createFile(root, req.body.path);
    res.json({ ok: true, path: relPath });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/tree/rename', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    collab.flushRoot(root);
    const relPath = treeOps.renamePath(root, req.body.path, req.body.newName);
    pathMoved(root, req.body.path, relPath);
    res.json({ ok: true, path: relPath });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Drag&drop move within the file tree (distinct from /api/tree/rename, which
// only renames in place). Responds 409 with conflict:true if the destination
// already has an entry with that name and overwrite wasn't set, so the
// client can ask "cancel or overwrite" and resubmit with overwrite:true.
app.post('/api/tree/move', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    collab.flushRoot(root);
    const relPath = treeOps.movePath(root, req.body.path, req.body.targetDir, !!req.body.overwrite);
    if (relPath !== req.body.path) {
      // Overwritten target: its editors/comments go first, then the moved entry's take its place.
      if (req.body.overwrite) pathMoved(root, relPath, null);
      pathMoved(root, req.body.path, relPath);
    }
    res.json({ ok: true, path: relPath });
  } catch (e) {
    if (e.conflict) return res.status(409).json({ conflict: true, isDir: e.isDir, error: e.message });
    res.status(400).json({ error: e.message });
  }
});

// Duplizieren / Kopieren+Einfügen im Dateibaum (#294). Reviewer: über REVIEWER_BLOCKED gesperrt.
app.post('/api/tree/copy', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    saveOpenDocs(root); // die Kopie bekommt den Live-Stand
    const relPath = treeOps.copyPath(root, req.body.path, req.body.targetDir, (bytes) => checkRootSpace(root, bytes));
    res.json({ ok: true, path: relPath });
  } catch (e) {
    // fs-Fehler nennen Serverpfade
    res.status(e.status || 400).json({ error: e.code ? 'Kopieren fehlgeschlagen.' : e.message });
  }
});

app.delete('/api/tree', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    collab.flushRoot(root); // a pending edit would otherwise recreate the deleted file
    treeOps.deletePath(root, req.query.path);
    pathMoved(root, req.query.path, null);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Drag&drop upload from the OS file explorer into a folder in the tree -
// bytes arrive base64-encoded in the JSON body (client reads via FileReader).
app.post('/api/tree/upload', bigJson, (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    if (req.body.overwrite) limits.forgetSizes(); // measure fresh; also covers the history snapshot below
    // Überschreiben zählt nur den Zuwachs.
    const replaced = req.body.overwrite ? fileSize(safeResolve(root, path.join(String(req.body.dir || ''), String(req.body.name || '')))) : 0;
    checkRootSpace(root, Math.floor(String(req.body.content || '').length * 0.75) - replaced);
    if (req.body.overwrite) collab.flushRoot(root);
    const relPath = treeOps.uploadFile(root, req.body.dir, req.body.name, req.body.content, !!req.body.overwrite);
    if (req.body.overwrite) limits.forgetSizes();
    // Überschriebene Textdatei: offene Editoren live auf den neuen Inhalt setzen
    if (req.body.overwrite && isTextFile(relPath)) {
      collab.applyExternalText(root, relPath, decodeText(Buffer.from(req.body.content, 'base64')));
    }
    res.json({ ok: true, path: relPath });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

app.post('/api/main-file', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  // Empty = back to auto-detection. Otherwise an existing .tex file whose name latexmk
  // can't misread as an option or shell command (#112); compile() checks it again.
  const rel = typeof req.body.path === 'string' ? req.body.path : '';
  if (rel) {
    const bad = mainPathError(rel);
    if (bad) return res.status(400).json({ error: bad });
    try {
      if (!fs.statSync(safeResolve(root, rel)).isFile()) throw new Error();
    } catch {
      return res.status(400).json({ error: 'Datei nicht gefunden.' });
    }
  }
  const prev = state.getMainFile(root);
  state.setMainFile(root, rel || null);
  // main.tex and thesis/main.tex both write main.pdf: drop the other file's
  // output so download/SyncTeX don't serve it until the next compile. Queued
  // behind running compiles so it doesn't pull the directory from under latexmk.
  if (prev && rel && prev !== rel && pdfNameFor(prev) === pdfNameFor(rel)) {
    compileChain = compileChain.then(() => fs.rmSync(path.join(root, OUT_DIR), { recursive: true, force: true })).catch(() => {});
  }
  res.json({ ok: true });
});

// --- Compile ---

// The Pi compiles one document at a time; a second request for the same
// project while it is still waiting shares the queued run.
// ponytail: one global queue - per-core workers if the server gets stronger.
let compileChain = Promise.resolve();
const queuedCompile = new Map(); // output dir -> promise of a not-yet-started run
const MAX_PENDING_COMPILES = Math.max(1, parseInt(process.env.MAX_PENDING_COMPILES, 10) || 2);
const pendingByUser = new Map(); // userId -> queued + running runs (DoS cap, #159)

// Identity of a project folder: inode, or the state epoch where inodes are 0 (Windows). null = gone.
function rootIdentity(root) {
  try {
    const ino = fs.statSync(root).ino;
    return ino ? `i${ino}` : `e${state.getEpoch(root)}`;
  } catch { return null; }
}

// opts.auto: autocompile run - its version snapshot is throttled like autosave.
function runCompile(root, main, userId, meta, { auto = false } = {}) {
  const outRel = outRelFor(root, userId);
  const key = path.join(root, outRel);
  // Group mode: everyone on the project sees the run; individual: only the compiling user.
  const to = outRel === OUT_DIR ? undefined : userId;
  if (queuedCompile.has(key)) return queuedCompile.get(key);
  const pending = pendingByUser.get(userId) || 0;
  if (pending >= MAX_PENDING_COMPILES) throw Object.assign(new Error(`Zu viele Kompilierungen gleichzeitig (max. ${MAX_PENDING_COMPILES}). Bitte warten, bis ein Lauf fertig ist.`), { status: 429 });
  pendingByUser.set(userId, pending + 1);
  const identAtEnqueue = rootIdentity(root);
  broadcast(root, { type: 'compileStatus', status: 'running' }, to);
  const run = compileChain
    .then(() => {
      queuedCompile.delete(key);
      // Rights and project identity are re-checked when the job starts, not only when it was queued (#188).
      const u = auth.findUserById(userId);
      if (!u || isParked(root) || !canAccessRoot(u, root) || rootIdentity(root) !== identAtEnqueue) {
        throw Object.assign(new Error('Kein Zugriff mehr auf dieses Projekt.'), { status: 403 });
      }
      return doCompile(root, main, outRel, to, meta, auto);
    })
    .catch((e) => {
      // Otherwise every client's status would stay on 'running'.
      console.error('[compile]', root, e);
      broadcast(root, { type: 'compileStatus', status: 'error', log: e && e.status ? e.message : 'Kompilierung fehlgeschlagen.' }, to);
      throw e;
    })
    .finally(() => {
      const n = (pendingByUser.get(userId) || 1) - 1;
      if (n > 0) pendingByUser.set(userId, n); else pendingByUser.delete(userId);
    });
  queuedCompile.set(key, run);
  compileChain = run.catch(() => {});
  return run;
}

// A failing version snapshot (unreadable file, full disk) must not fail the save/compile it belongs to.
function safeSnapshot(root, opts) {
  try {
    return history.snapshot(root, opts);
  } catch (e) {
    console.error('[history] Snapshot fehlgeschlagen:', root, e.message);
    return null;
  }
}

async function doCompile(root, main, outRel, to, meta, auto) {
  lastAutocompileAt.set(root, Date.now()); // the flush below must not trigger a second autocompile
  collab.flushRoot(root);
  const t0 = Date.now();
  const result = await compile(root, main, state.getProjectSettings(root), outRel);
  limits.forgetSizes(); // the output grew the folder
  result.durationMs = Date.now() - t0;
  try {
    if (result.pdfPath) state.addCompileTime(root, { ms: result.durationMs, at: new Date().toISOString(), ...meta });
  } catch (e) {
    console.error('[compile] Laufzeit nicht gespeichert:', e.message);
  }
  const status = result.success ? 'success' : result.pdfPath ? 'warning' : 'error';
  broadcast(root, { type: 'compileStatus', status, log: result.log, errors: result.errors || [], warnings: result.warnings || [] }, to);
  if (result.pdfPath) broadcast(root, { type: 'pdfChanged', path: result.pdfPath }, to);
  safeSnapshot(root, { trigger: auto ? 'autocompile' : 'compile' });
  return result;
}

app.post('/api/compile', limitCompile, ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const main = mainFileOf(root);
  if (!main) return res.status(400).json({ error: 'Keine .tex-Hauptdatei gefunden.' });
  try {
    res.json(await runCompile(root, main, req.user.id));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Kompilierung fehlgeschlagen.' });
  }
}));

// "Clear cached files" im Log: Ausgabeordner (aux, PDF, synctex …) löschen.
// Group mode clears the shared folder incl. the per-user ones (just caches).
app.post('/api/compile/clear-cache', ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const dir = path.join(root, outRelFor(root, req.user.id));
  // Same queue as the runs (#259): never delete under a running latexmk. A run requested
  // from now on starts after the clearing, it doesn't join one that is queued before it.
  queuedCompile.delete(dir);
  const cleared = compileChain.then(() => fs.rmSync(dir, { recursive: true, force: true }));
  compileChain = cleared.catch(() => {});
  await cleared;
  res.json({ ok: true });
}));

// --- Settings ---

app.get('/api/wordcount', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const main = mainFileOf(root);
  if (!main) return res.status(404).json({ error: 'Keine .tex-Hauptdatei gefunden.' });
  try {
    collab.flushRoot(root); // noch nicht gespeicherte Eingaben zählen mit
    res.json(wordcount.countWords(root, main));
  } catch {
    res.status(404).json({ error: 'Datei nicht gefunden oder nicht lesbar.' });
  }
});

app.get('/api/settings', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  res.json({ settings: state.getProjectSettings(root) });
});

const COMPILERS = ['pdflatex', 'xelatex', 'lualatex'];

app.post('/api/settings', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { compiler, stopOnFirstError, autocompile, compileMode } = req.body;
  const patch = {};
  if (compiler !== undefined) {
    if (!COMPILERS.includes(compiler)) return res.status(400).json({ error: 'Unbekannter Compiler.' });
    patch.compiler = compiler;
  }
  if (compileMode !== undefined) patch.compileMode = compileMode === 'group' ? 'group' : 'individual';
  if (stopOnFirstError !== undefined) patch.stopOnFirstError = !!stopOnFirstError;
  if (autocompile !== undefined) patch.autocompile = !!autocompile;
  res.json({ settings: state.setProjectSettings(root, patch) });
});

app.get('/api/pdf', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  try {
    const abs = safeResolve(root, req.query.path);
    res.setHeader('Content-Type', 'application/pdf');
    setUserContentHeaders(res, 'application/pdf'); // any project file, always typed as PDF; nosniff as an extra safeguard
    res.setHeader('Cache-Control', 'no-store');
    streamFile(res, abs);
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

// #293: vorhandenes PDF und ob Quelldateien neuer sind. Zugriffsprüfung wie GET /api/pdf.
app.get('/api/pdf/status', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  collab.flushRoot(root); // noch nicht gespeicherte Änderungen zählen mit
  res.json(pdfStatus(root, activeMainPdfAbs(root, req.user.id), mainFileOf(root)));
});

// Raw byte stream for previewing arbitrary project files (images, reference
// PDFs) in a tab - unlike /api/file (base64 JSON), this is a direct stream
// so <img>/<iframe> can point straight at the URL. Sandboxed (#113): opened
// directly, an uploaded SVG must not run script in the app's origin.
app.get('/api/raw', (req, res) => {
  const root = requireSyncRoot(req, res);
  if (!root) return;
  try {
    const abs = safeResolve(root, req.query.path);
    const type = rawMime(abs);
    res.setHeader('Content-Type', type);
    setUserContentHeaders(res, type);
    res.setHeader('Cache-Control', 'no-store');
    streamFile(res, abs);
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

// Download the whole project as a .zip (File -> Download -> Source in the
// menu bar), skipping the same generated/hidden dirs the file
// tree already hides (fsTree.isIgnored).
app.get('/api/export', ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const main = mainFileOf(root);
  if (!main) return res.status(400).json({ error: 'Keine Hauptdatei festgelegt.' });
  collab.flushRoot(root);
  try {
    const { data, fmt } = await exporter.exportProject(root, main, String(req.query.format));
    const name = `${path.basename(root) || 'dokument'}.${fmt.ext}`;
    res.setHeader('Content-Type', fmt.mime);
    res.setHeader('Content-Disposition', `attachment; filename="export.${fmt.ext}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    setUserContentHeaders(res, fmt.mime); // HTML export = the user's document: never as a page of the app
    res.send(data);
  } catch (e) {
    res.status(e.code === 'ENOENT' ? 501 : 400).json({ error: e.message.slice(0, 500) });
  }
}));

app.get('/api/download/zip', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const name = path.basename(root) || 'project';
  collab.flushRoot(root);
  res.attachment(`${name}.zip`);
  setUserContentHeaders(res, 'application/zip');
  const archive = new ZipArchive({ zlib: { level: 9 } });
  pipeZip(archive, res);
  archive.directory(root, false, (entry) => {
    const parts = entry.name.split('/');
    return parts.some((p) => isIgnored(p)) ? false : entry;
  });
  archive.finalize();
});

// --- SyncTeX (code <-> PDF position) ---

app.get('/api/synctex/forward', ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { file, line } = req.query;
  if (!file || !line) return res.status(400).json({ error: 'file und line sind erforderlich.' });
  try { synctex.checkForward(line); } catch { return res.status(400).json({ error: 'Ungültige Parameter.' }); }
  const pdfAbs = activeMainPdfAbs(root, req.user.id);
  if (!pdfAbs || !fs.existsSync(pdfAbs)) {
    return res.status(400).json({ error: 'Noch kein PDF vorhanden - zuerst kompilieren.' });
  }
  try {
    const texAbs = safeResolve(root, file);
    const result = await synctex.forward(pdfAbs, texAbs, line);
    res.json(result);
  } catch (e) {
    if (!e.badInput) console.error('synctex:', e.message);
    res.status(400).json({ error: e.badInput ? e.message : 'SyncTeX-Abfrage fehlgeschlagen.' });
  }
}));

app.get('/api/synctex/inverse', ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { page, x, y } = req.query;
  if (!page || x === undefined || y === undefined) {
    return res.status(400).json({ error: 'page, x und y sind erforderlich.' });
  }
  try { synctex.checkInverse(page, x, y); } catch { return res.status(400).json({ error: 'Ungültige Parameter.' }); }
  const pdfAbs = activeMainPdfAbs(root, req.user.id);
  if (!pdfAbs || !fs.existsSync(pdfAbs)) {
    return res.status(400).json({ error: 'Noch kein PDF vorhanden - zuerst kompilieren.' });
  }
  try {
    res.json(await synctex.inverseInProject(root, pdfAbs, page, x, y));
  } catch (e) {
    if (!e.badInput) console.error('synctex:', e.message);
    res.status(400).json({ error: e.badInput ? e.message : 'SyncTeX-Abfrage fehlgeschlagen.' });
  }
}));

// --- Comments ---

app.get('/api/comments', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  res.json({ comments: comments.listAll(root) });
});

function canWriteRoot(user, root) {
  const role = roleOf(user, root);
  return role === 'owner' || role === 'editor';
}

function authorOf(user) {
  return { id: user.id, name: auth.toPublicUser(user).username };
}

// Eigener Beitrag oder Owner/Admin (Altbestand ohne Autor: nur Owner/Admin).
function mayChange(user, root, item) {
  return canManageRoot(user, root) || (!!item.author && item.author.id === user.id);
}

function commentText(req, res) {
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text) res.status(400).json({ error: 'text ist erforderlich.' });
  else if (text.length > limits.get('commentMaxChars')) {
    res.status(413).json({ error: `Kommentar zu lang (max. ${limits.get('commentMaxChars')} Zeichen).` });
    return '';
  }
  return text;
}

// result: Kommentar | null (nicht gefunden) | false (verboten)
function commentResult(res, root, relPath, result) {
  if (result === null) return res.status(404).json({ error: 'Nicht gefunden.' });
  if (result === false) return res.status(403).json({ error: 'Nur eigene Beitraege (oder der Eigentuemer) duerfen geaendert werden.' });
  broadcast(root, { type: 'commentsChanged', path: relPath });
  res.json({ comment: result });
}

app.post('/api/comments', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { path: relPath, from, to, anchorText } = req.body;
  if (!relPath || typeof from !== 'number' || typeof to !== 'number') {
    return res.status(400).json({ error: 'path, from, to und text sind erforderlich.' });
  }
  let canon;
  try {
    if (typeof relPath !== 'string') throw new Error();
    canon = textPath(root, relPath);
    if (!fs.statSync(path.join(root, canon)).isFile()) throw new Error();
  } catch {
    return res.status(400).json({ error: 'path muss eine Textdatei im Projekt sein.' });
  }
  if ([comments.ORPHANED, '__proto__', 'constructor', 'prototype'].includes(canon) || (anchorText !== undefined && (typeof anchorText !== 'string' || anchorText.length > 20000))) {
    return res.status(400).json({ error: 'Ungültiger path oder anchorText.' });
  }
  const text = commentText(req, res);
  if (!text) return;
  const comment = comments.add(root, canon, { from, to, anchorText, text, author: authorOf(req.user) });
  broadcast(root, { type: 'commentsChanged', path: canon });
  res.json({ comment });
});

app.patch('/api/comments/:id', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const text = commentText(req, res);
  if (!text) return;
  const relPath = req.body.path;
  const r = comments.edit(root, relPath, req.params.id, null, text, (c) => mayChange(req.user, root, c), authorOf(req.user));
  commentResult(res, root, relPath, r);
});

app.post('/api/comments/:id/replies', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const text = commentText(req, res);
  if (!text) return;
  const relPath = req.body.path;
  commentResult(res, root, relPath, comments.reply(root, relPath, req.params.id, { text, author: authorOf(req.user) }));
});

app.patch('/api/comments/:id/replies/:rid', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const text = commentText(req, res);
  if (!text) return;
  const relPath = req.body.path;
  const r = comments.edit(root, relPath, req.params.id, req.params.rid, text, (c) => mayChange(req.user, root, c), authorOf(req.user));
  commentResult(res, root, relPath, r);
});

app.delete('/api/comments/:id/replies/:rid', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const relPath = req.query.path;
  commentResult(res, root, relPath, comments.removeReply(root, relPath, req.params.id, req.params.rid, (c) => mayChange(req.user, root, c)));
});

// Erledigt / wieder offen: jeder mit Schreib- oder Kommentarrecht (Positivliste, neue Rollen bleiben draussen).
app.post('/api/comments/:id/resolve', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!['owner', 'editor', 'reviewer'].includes(roleOf(req.user, root))) return res.status(403).json({ error: 'Kein Kommentarrecht.' });
  const { path: relPath, resolved } = req.body;
  if (typeof resolved !== 'boolean') return res.status(400).json({ error: 'resolved ist erforderlich.' });
  const r = comments.setResolved(root, relPath, req.params.id, resolved);
  if (r === false) return res.status(409).json({ error: 'Vorschläge werden angenommen oder abgelehnt.' });
  commentResult(res, root, relPath, r);
});

// Annehmen eines Vorschlags reservieren: nur wer den Zuschlag hat, schreibt ihn in die Datei.
const claimed = new Map(); // comment id -> gueltig bis
app.post('/api/comments/:id/claim', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canWriteRoot(req.user, root)) return res.status(403).json({ error: 'Nur mit Schreibrecht.' });
  const { id } = req.params;
  if (req.body.release) claimed.delete(id);
  else if (claimed.get(id) > Date.now() || comments.authorIdOf(root, req.body.path, id) === undefined) {
    return res.status(409).json({ error: 'Der Vorschlag wird oder wurde bereits von jemand anderem bearbeitet.' });
  } else claimed.set(id, Date.now() + 30000);
  res.json({ ok: true });
});

app.delete('/api/comments/:id', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const relPath = req.query.path;
  if (!relPath) return res.status(400).json({ error: 'path ist erforderlich.' });
  // Altkommentare ohne Autor bleiben fuer alle loeschbar (wie bisher).
  // Vorschlaege darf jeder mit Schreibrecht annehmen/ablehnen.
  const ok = comments.remove(root, relPath, req.params.id, (c) => !c.author || mayChange(req.user, root, c) || (c.suggestion && canWriteRoot(req.user, root)));
  if (ok === null) return res.status(403).json({ error: 'Nur eigene Kommentare (oder der Eigentuemer) duerfen geloescht werden.' });
  if (ok) broadcast(root, { type: 'commentsChanged', path: relPath });
  res.json({ ok });
});

// --- Verlauf / History ---

app.get('/api/history', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  res.json({ entries: history.list(root) });
});

app.post('/api/history/label', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { id, name } = req.body;
  if (!id || !name || !name.trim()) return res.status(400).json({ error: 'id und name sind erforderlich.' });
  if (typeof name !== 'string' || name.trim().length > limits.get('labelMaxChars')) return res.status(413).json({ error: `Bezeichnung zu lang (max. ${limits.get('labelMaxChars')} Zeichen).` });
  try {
    const entry = history.addLabel(root, id, name.trim());
    res.json({ entry });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/history/diff', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { id, to, file } = req.query;
  if (!id || !to || !file) return res.status(400).json({ error: 'id, to und file sind erforderlich.' });
  try {
    const parts = history.diffBetween(root, id, to, file);
    res.json({ parts });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/history/restore', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canWriteRoot(req.user, root)) return res.status(403).json({ error: 'Kein Schreibrecht.' });
  const { id, file } = req.body;
  try {
    if (!id || typeof file !== 'string' || !isTextFile(file)) throw new Error('id und Textdatei sind erforderlich.');
    const abs = assertUserPath(root, file);
    const buf = history.readSnapshotBuffer(root, id, file);
    if (buf === null) throw new Error('Datei war in dieser Version nicht vorhanden.');
    if (!treeOps.noLinks(root, abs)) throw new Error('Der Zielpfad ist eine Verknüpfung, es wurde nichts geändert.');
    checkRootSpace(root, buf.length - fileSize(abs));
    saveOpenDocs(root);
    history.snapshot(root, { trigger: 'restore' }); // aktuellen Stand sichern
    // Gelöschte Datei (#266): fehlende Ordner wieder anlegen; steht etwas im Weg, bleibt es stehen.
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Ordner');
    } catch {
      return res.status(409).json({ error: `„${file}“ kann nicht wiederhergestellt werden: am Zielpfad liegt inzwischen ein Ordner bzw. eine Datei statt eines Ordners.` });
    }
    state.markSelfWrite(abs, buf);
    fs.writeFileSync(abs, buf);
    collab.applyExternalText(root, file, decodeText(buf)); // live fuer alle offenen Editoren
    const entry = safeSnapshot(root, { label: `Wiederhergestellt: ${file}`, trigger: 'restore' });
    res.json({ ok: true, entry });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

// Projekt-Papierkorb (.trash): ansehen alle Mitglieder, ändern nur mit Schreibrecht.
app.get('/api/history/trash', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  res.json({ items: treeOps.listTrash(root) });
});

app.post('/api/history/trash/restore', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canWriteRoot(req.user, root)) return res.status(403).json({ error: 'Kein Schreibrecht.' });
  try {
    collab.flushRoot(root); // ungespeicherte Eingaben zählen als vorhandene Datei
    res.json({ ok: true, path: treeOps.restoreTrash(root, req.body.id) });
  } catch (e) {
    // fs-Fehler tragen Serverpfade, nie weitergeben.
    res.status(e.conflict ? 409 : 400).json({ error: e.code ? 'Wiederherstellen fehlgeschlagen.' : e.message });
  }
});

app.delete('/api/history/trash', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canWriteRoot(req.user, root)) return res.status(403).json({ error: 'Kein Schreibrecht.' });
  try {
    treeOps.emptyTrash(root);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Papierkorb konnte nicht vollständig geleert werden.' });
  }
});

// --- Search / Replace ---

app.get('/api/refs', ah(async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  res.json(await collectRefs(root));
}));

app.get('/api/search', limitSearch, async (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  const { q, regex, caseSensitive, wholeWord } = req.query;
  try {
    const results = await searchProject(root, String(q || ''), {
      regex: regex === 'true',
      caseSensitive: caseSensitive === 'true',
      wholeWord: wholeWord === 'true',
    });
    res.json({ results, more: results.more });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Latin-1 -> UTF-8, only on request; the snapshot before it keeps the original bytes.
app.post('/api/file/convert-utf8', (req, res) => {
  const root = requireRoot(req, res);
  if (!root) return;
  if (!canWriteRoot(req.user, root)) return res.status(403).json({ error: 'Kein Schreibrecht.' });
  const file = String((req.body && req.body.path) || '');
  try {
    if (!isTextFile(file) || isIgnored(file.split('/')[0])) throw new Error('Keine Textdatei.');
    const abs = safeResolve(root, file);
    const buf = fs.readFileSync(abs);
    if (decodeText(buf) !== null) return res.json({ ok: true, converted: false });
    collab.flushRoot(root);
    history.snapshot(root, { label: `Vor UTF-8-Umwandlung: ${file}`, trigger: 'restore' });
    const content = toUtf8Text(buf);
    checkRootSpace(root, Buffer.byteLength(content) - buf.length);
    state.markSelfWrite(abs, content);
    fs.writeFileSync(abs, content, 'utf8');
    collab.applyExternalText(root, file, content);
    res.json({ ok: true, converted: true });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

// Last middleware: thrown/rejected route errors answer 500 instead of crashing the server.
const BODY_ERRORS = { 'entity.too.large': 'Die Anfrage ist zu groß.', 'entity.parse.failed': 'Ungültige Anfrage.' };
app.use((err, req, res, next) => {
  const ref = crypto.randomBytes(4).toString('hex');
  if (!err.status || err.status >= 500) {
    console.error('[route]', ref, req.method, req.path, err.cause || err);
    audit('server_error', req, { status: err.status || 500, error: clip(err.message, 100) });
  }
  if (res.headersSent) return next(err);
  // Node errors carry absolute paths: never hand them to the client.
  res.status(err.status || 500).json({ error: err.status && err.status < 500 ? BODY_ERRORS[err.type] || err.message : `Interner Fehler (Referenz ${ref}).` });
});

const server = http.createServer(app);
wss = new WebSocketServer({ noServer: true, maxPayload: collab.WS_MAX_PAYLOAD });
yjsWss = new WebSocketServer({ noServer: true, maxPayload: collab.WS_MAX_PAYLOAD });
yjsReviewerWss = new WebSocketServer({ noServer: true, maxPayload: collab.REVIEWER_MAX_PAYLOAD });

// Dateien, deren Speichern gerade scheitert (für flushAll).
// ponytail: wird ein Projekt währenddessen verschoben/gelöscht, bleibt der Eintrag -> eine Warnung zu viel beim Beenden.
const unsaved = new Set();
collab.setHooks({
  markSelfWrite: (root, rel, text) => state.markSelfWrite(safeResolve(root, rel), text),
  onPersist: (root) => {
    safeSnapshot(root, { trigger: 'autosave' });
    maybeAutocompile(root, null);
    warnQuota(root);
  },
  // Disk write failed (retried with backoff) / works again: tell the windows on this project.
  onSaveState: (root, rel, failed) => {
    unsaved[failed ? 'add' : 'delete'](`${path.basename(root)}/${rel}`);
    broadcast(root, { type: 'saveFailed', path: rel, failed });
  },
});

function rejectUpgrade(socket, code, text) {
  socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

// /ws = app events (tree/pdf/compile), /yjs/<projectId>/<file> = live text sync.
server.on('upgrade', (req, socket, head) =>
  handleUpgrade(req, socket, head).catch((e) => {
    console.error('[upgrade]', e);
    socket.destroy();
  }),
);

async function handleUpgrade(req, socket, head) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }
  // Cross-site WebSocket hijacking guard (cookies ride along on upgrades).
  if (authMw.LOCAL_MODE && (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '') || !launchKey.hasCookie(req, LOCAL_KEY))) return rejectUpgrade(socket, 403, 'Forbidden');
  const origin = req.headers.origin;
  if (origin) {
    let host = null;
    try {
      host = new URL(origin).host;
    } catch {}
    if (host !== req.headers.host) return rejectUpgrade(socket, 403, 'Forbidden');
  }
  if (url.pathname === '/ws') {
    return wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', (e) => console.warn('[ws] WebSocket-Fehler', e.code || e.message)); // see collab.handleConnection
      wss.emit('connection', ws, req);
    });
  }
  if (!url.pathname.startsWith('/yjs/')) return rejectUpgrade(socket, 404, 'Not Found');
  const parts = url.pathname.slice(5).split('/');
  if (parts.length !== 2) return rejectUpgrade(socket, 400, 'Bad Request');
  let root;
  let rel;
  try {
    root = path.resolve(PROJECTS_DIR, decodeURIComponent(parts[0]));
    rel = canonRel(decodeURIComponent(parts[1]));
    safeResolve(root, rel);
  } catch {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }
  const userId = await authMw.getUserIdFromUpgradeRequest(req);
  const user = userId && auth.findUserById(userId);
  if (!user) return rejectUpgrade(socket, 401, 'Unauthorized');
  if (!canAccessRoot(user, root) || !isTextFile(rel) || !fs.existsSync(root)) return rejectUpgrade(socket, 403, 'Forbidden');
  // Re-checked per message: revoked/demoted/deleted users lose access on the open socket too.
  const readOnly = () => {
    const u = auth.findUserById(userId);
    return u && canAccessRoot(u, root) ? !canWriteRoot(u, root) : null;
  };
  // A reviewer may only set/remove anchors of their own comments (deleting: comment already gone is fine), a viewer none.
  const ownsAnchor = (id, isDelete) => {
    if (roleOf(auth.findUserById(userId), root) === 'viewer') return false;
    const a = comments.authorIdOf(root, rel, id);
    return a === userId || (isDelete && a === undefined);
  };
  (readOnly() ? yjsReviewerWss : yjsWss).handleUpgrade(req, socket, head, (ws) => {
    ws.userId = userId;
    ws.userName = auth.toPublicUser(user).username;
    ws.sessionId = req.wsSessionId;
    ws.root = path.resolve(root);
    collab.handleConnection(ws, root, rel, url.searchParams.get('epoch'), readOnly, ownsAnchor);
  });
}

wss.on('connection', (ws, req) => {
  // The first message (subscribe) can arrive while the session is still being looked up.
  const ready = authMw
    .getUserIdFromUpgradeRequest(req)
    .catch((e) => {
      console.error('[ws]', e);
      return null;
    })
    .then((userId) => {
      if (!userId) return ws.close();
      ws.userId = userId;
      ws.sessionId = req.wsSessionId;
    });
  ws.on('message', async (data) => {
    await ready;
    if (!ws.userId) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg && msg.type === 'ping') return ws.readyState === 1 && ws.send('{"type":"pong"}'); // client heartbeat
    if (!msg || msg.type !== 'subscribe') return;
    const user = auth.findUserById(ws.userId);
    const r = user && msg.projectId ? windowRoot({ user, get: () => String(msg.projectId), query: {} }) : {};
    if (msg.projectId && !r.root) {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'projectGone', projectId: String(msg.projectId) }));
      return wsSubscribe(ws, null);
    }
    wsSubscribe(ws, r.root || null);
  });
  ws.on('close', () => {
    if (ws.root) releaseWatcher(ws.root);
  });
});

// Without ADMIN_PASSWORD the first admin gets a random one-time password. It only goes into this file
// (0600, for whoever runs the host), never into the log (docker logs keep it); with the vault it lies in
// VAULT_DIR next to the encrypted data, because DATA_DIR is tmpfs inside the container there.
const INITIAL_PASSWORD_FILE = path.join(HOST_DIR, 'initial-admin-password.txt');
// The former hard-coded fallback and the old .env.example value are public -> treated as "not set".
const { PUBLIC_PASSWORDS } = auth;

function writeInitialPassword() {
  const password = crypto.randomBytes(12).toString('base64url');
  fs.mkdirSync(HOST_DIR, { recursive: true });
  fs.rmSync(INITIAL_PASSWORD_FILE, { force: true }); // mode only applies to a newly created file
  fs.writeFileSync(INITIAL_PASSWORD_FILE, password + '\n', { mode: 0o600 });
  return password;
}

function initialPasswordHint(user) {
  console.warn(
    `[auth] Admin "${user.username}" (${user.email}) hat ein zufälliges Einmal-Passwort, es steht in ${INITIAL_PASSWORD_FILE} ` +
      '(Docker: im eingebundenen Datenordner auf dem Host). Bis es nach dem ersten Login geändert ist, ist das Konto gesperrt; ' +
      'danach wird die Datei gelöscht. Eigenes Passwort stattdessen: ADMIN_PASSWORD in .env (wirkt nur beim allerersten Start).'
  );
}

// Called after every password change: once no account has to change its one-time password, the file goes.
function initialPasswordDone() {
  if (auth.users.some((u) => u.mustChangePassword)) return;
  try {
    fs.rmSync(INITIAL_PASSWORD_FILE, { force: true });
  } catch (e) {
    console.error(`[auth] ${INITIAL_PASSWORD_FILE} nicht löschbar, bitte von Hand entfernen:`, e.message);
  }
}

// Later starts: an admin still on a public password (installs from before #116 that never changed the
// fallback) gets a one-time password instead. A pending one-time password is pointed to again, or
// replaced if its file is gone (otherwise the account could never be unlocked).
async function checkInitialPassword() {
  if (authMw.LOCAL_MODE) return;
  for (const u of auth.users) {
    if (!u.isAdmin || u.passwordChangedAt || u.mustChangePassword) continue; // only never-changed admins
    for (const pw of PUBLIC_PASSWORDS) {
      if (!(await auth.verifyPassword(u, pw))) continue;
      const revoked = await auth.resetInitialPassword(u, writeInitialPassword());
      console.warn(
        `[auth] Admin "${u.username}" hatte noch ein öffentlich bekanntes Passwort - durch ein Einmal-Passwort ersetzt, ` +
          `alle Sitzungen beendet und ${revoked} Desktop-/MCP-Token widerrufen.`
      );
      break;
    }
  }
  const pending = auth.users.find((u) => u.mustChangePassword);
  if (!pending) return initialPasswordDone();
  if (!fs.existsSync(INITIAL_PASSWORD_FILE)) await auth.resetInitialPassword(pending, writeInitialPassword());
  initialPasswordHint(pending);
}

// ADMIN_PASSWORD only counts at the very first start: once the admin account is saved, the clear text
// has no business staying in .env (#181/#259, Docker passes it as environment and has no .env file here).
function removeEnvAdminPassword() {
  if (!auth.users.some((u) => u.isAdmin)) return;
  const file = path.join(__dirname, '..', '.env');
  try {
    if (!fs.existsSync(file)) return;
    const real = fs.realpathSync(file);
    const old = fs.readFileSync(real, 'utf8');
    const next = old.replace(/^([ \t]*(?:export[ \t]+)?ADMIN_PASSWORD[ \t]*=)[^\r\n]*/gm, '$1');
    delete process.env.ADMIN_PASSWORD;
    if (next === old) return;
    // tmp + rename: a crash mid-write must not truncate the .env (SESSION_SECRET etc.).
    const tmp = real + '.tmp';
    fs.writeFileSync(tmp, next, { mode: fs.statSync(real).mode & 0o777 });
    fs.renameSync(tmp, real);
    console.log('[auth] ADMIN_PASSWORD wurde aus der .env entfernt (nur beim ersten Start nötig).');
  } catch (e) {
    console.warn('[auth] ADMIN_PASSWORD konnte nicht aus der .env entfernt werden, bitte von Hand leeren:', e.message);
  }
}

// Creates the admin account on first boot (no users.json yet) from
// ADMIN_EMAIL/ADMIN_PASSWORD, and migrates the old single-user
// activeRoot/recentRoots from workspace.json onto that admin so they keep
// their previously open project instead of starting from an empty dashboard.
async function bootstrapAdmin() {
  if (auth.users.length > 0) return checkInitialPassword();
  const email = process.env.ADMIN_EMAIL;
  let password = process.env.ADMIN_PASSWORD;
  if (password && PUBLIC_PASSWORDS.has(password)) {
    console.warn('[auth] ADMIN_PASSWORD ist ein öffentlich bekannter Beispielwert und wird ignoriert.');
    password = '';
  }
  if (authMw.LOCAL_MODE && !password) {
    // Lokal meldet sich niemand an → zufälliges Passwort statt des bekannten Fallbacks.
    await auth.createUser({ email: 'lokal@local.host', password: crypto.randomBytes(24).toString('hex'), username: 'lokal', isAdmin: true });
    return;
  }
  const generated = !password;
  if (generated) password = writeInitialPassword();
  if (!email) console.warn('[auth] ADMIN_EMAIL nicht gesetzt - der Admin bekommt die Adresse admin@local.host.');
  const adminUser = await auth.createUser({
    email: email || 'admin@local.host',
    password,
    username: process.env.ADMIN_USERNAME || 'admin',
    isAdmin: true,
    mustChangePassword: generated,
  });
  state.migrateLegacyGlobalState(adminUser.id);
  console.log(`[auth] Admin-Konto angelegt: ${adminUser.email}`);
  if (generated) initialPasswordHint(adminUser);
}

// Re-arm a watcher for every user's project that was still open before a
// restart (mirrors the old single-user startup behaviour, just per user).
function restoreWatchers() {
  for (const root of Object.values(state.workspace.activeRootByUser)) {
    if (root && fs.existsSync(root)) ensureWatcher(root);
  }
}

// Sync-Papierkorb (.trash im Projekt) aller Projekte unter PROJECTS_DIR nach 30 Tagen leeren.
// Fremde, per Pfad geöffnete Ordner bleiben unberührt; geparkte Projekte laufen erst nach dem Zurückholen ab.
function purgeAllTrash({ atStart = false } = {}) {
  const subdirs = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : [])
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => path.join(d, e.name));
  const usersDir = path.join(PROJECTS_DIR, 'users');
  for (const base of [PROJECTS_DIR, ...subdirs(usersDir)]) {
    if (atStart) projects.removeStaleCopies(base); // only before listen(): later a copy may be under way
    for (const root of subdirs(base)) {
      if (root === usersDir) continue;
      try {
        treeOps.purgeTrash(root);
      } catch (e) {
        console.error('[trash]', root, e.message);
      }
    }
  }
}

// Electron-Shell vor dem Beenden (#279): offene Änderungen schreiben; liefert die Dateien, bei denen das scheitert.
async function flushAll() {
  collab.flushAll();
  if (!unsaved.size) await vault.flush(); // flush beendet den Vault-Watcher: nur, wenn die App wirklich endet
  return [...unsaved];
}
module.exports = { flushAll };

// docker stop / Ctrl+C: get pending live edits onto disk first.
function shutdown() {
  collab.flushAll();
  vault.flush();
  process.exit(0);
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGBREAK']) process.on(sig, shutdown);
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => {
  console.error('[uncaughtException]', e);
  // State is unknown now: save open live edits, then exit (Docker/systemd restarts).
  try {
    collab.flushAll();
    vault.flush();
  } catch {}
  process.exit(1);
});

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  require('child_process').spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

// Lokal: Browserfenster zu → kein /ws-Client mehr → Änderungen sichern und beenden.
// ponytail: 30 s Gnadenfrist deckt Neuladen und langsamen Browserstart ab (LOCAL_IDLE_MS). Verwirft der
// Browser einen lange inaktiven Tab, ist der Server danach weg → einfach neu starten (Verknüpfung).
const LOCAL_IDLE_MS = Number(process.env.LOCAL_IDLE_MS) || 30000;

bootstrapAdmin()
  .then(() => {
    removeEnvAdminPassword();
    restoreWatchers();
    purgeAllTrash({ atStart: true });
    setInterval(() => purgeAllTrash(), 86400000).unref();
    if (authMw.LOCAL_MODE) {
      // Zweiter Start, während schon einer läuft: nur den Browser öffnen.
      server.on('error', (e) => {
        if (e.code !== 'EADDRINUSE') throw e;
        if (process.env.LIDE_ELECTRON) return process.emit('lide-listen-error', e); // main.js zeigt den Dialog (#278)
        launchKey.openRunning(path.dirname(PROJECTS_DIR), PORT);
        process.exit(0);
      });
      let idleSince = Date.now();
      setInterval(() => {
        if (wss.clients.size > 0) idleSince = Date.now();
        else if (Date.now() - idleSince > LOCAL_IDLE_MS) shutdown();
      }, 2000).unref();
    }
    server.listen(PORT, authMw.LOCAL_MODE ? '127.0.0.1' : undefined, () => {
      console.log(`LaTeX-IDE laeuft auf http://localhost:${PORT}`);
      if (legal.SOURCE_WARNING) console.warn(`[source] Warnung: ${legal.SOURCE_WARNING}`);
      if (!authMw.LOCAL_MODE && !PUBLIC_URL) console.warn(`[auth] Warnung: PUBLIC_URL fehlt - Reset-/Bestätigungs-/Einladungslinks nur für ${[...ALLOWED_HOSTS].join(', ')} (ALLOWED_HOSTS), sonst keine.`);
      if (authMw.LOCAL_MODE) {
        launchKey.save(path.dirname(PROJECTS_DIR), LOCAL_KEY);
        return process.env.LOCAL_NO_BROWSER || openBrowser(`http://localhost:${PORT}/?k=${LOCAL_KEY}`);
      }
      // Fetch the desktop installers in the background so the first download doesn't wait on GitHub.
      if (UPDATE_MODE !== 'off') for (const os of ['windows', 'macos']) desktopAssets.assetFile(os).catch(() => {});
    });
  })
  .catch((e) => {
    console.error('Fehler beim Start (Admin-Bootstrap):', e);
    process.exit(1);
  });
