// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Erzeugt die animierten GIFs fuer die README (docs/media/*.gif) aus der echten App.
//
//   node scripts/demo/record-demo.js [hero errors synctex collab]   (Standard: alle Szenen)
//
// Ablauf: Wegwerf-Server (Port 3099, frisches DATA_DIR im Temp, Demo-Nutzer Alice/Bob, Demo-Dokumente
// werden hier geschrieben) -> pro Szene ein Playwright-Video -> ffmpeg (palettegen/paletteuse) -> GIF.
// Voraussetzungen: TeX Live (latexmk, synctex) im PATH, ein Chromium und ffmpeg MIT GIF/palettegen.
// Nichts davon ist Abhaengigkeit des Repos; Werkzeuge kommen aus DEMO_TOOLS (Ordner mit
// node_modules/playwright-core und node_modules/ffmpeg-static, Standard: <Temp>/demo-tools):
//   mkdir <Temp>/demo-tools && cd <Temp>/demo-tools && npm i playwright-core ffmpeg-static
// Optional: CHROMIUM=<Pfad zur chrome.exe/chromium>, FFMPEG=<Pfad>, DEMO_PORT, OUT_DIR.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..');
const OUT_DIR = process.env.OUT_DIR || path.join(REPO, 'docs', 'media');
const PORT = process.env.DEMO_PORT || '3099';
const TOOLS = process.env.DEMO_TOOLS || path.join(os.tmpdir(), 'demo-tools');
const PASSWORD = require('crypto').randomBytes(12).toString('hex'); // pro Lauf neu, nur fuer die Wegwerf-Instanz
const BASE = `http://127.0.0.1:${PORT}`;

function load(name) {
  for (const p of [path.join(TOOLS, 'node_modules', name), name]) {
    try { return require(p); } catch {}
  }
  throw new Error(`${name} nicht gefunden (DEMO_TOOLS=${TOOLS}, siehe Kopf der Datei)`);
}

function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local') : path.join(os.homedir(), '.cache'), 'ms-playwright');
  const dirs = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort() : [];
  for (const d of dirs.reverse()) {
    for (const rel of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      const p = path.join(root, d, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error('Kein Chromium gefunden (CHROMIUM=<Pfad> setzen)');
}

function findFfmpeg() {
  if (process.env.FFMPEG) return process.env.FFMPEG;
  try { return load('ffmpeg-static'); } catch {}
  return 'ffmpeg';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[demo]', ...a);

// --- Wegwerf-Server -------------------------------------------------------------------------

let dataRoot; // DATA_DIR des Demo-Servers
async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-demo-'));
  for (const d of ['server', 'client']) fs.cpSync(path.join(REPO, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(dir, 'package.json'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  dataRoot = dataDir;
  const env = {
    ...process.env, PORT, DATA_DIR: dataDir, LATEX_IDE_LOCAL: path.join(dir, 'local'),
    NODE_PATH: path.join(REPO, 'node_modules'), ADMIN_PASSWORD: PASSWORD, ADMIN_USERNAME: 'alice', ADMIN_EMAIL: 'alice@example.test',
  };
  for (const k of ['SMTP_HOST', 'DATA_KEY', 'VAULT_DIR', 'LOCAL_MODE', 'UPDATE_MODE', 'REMOTE_URL']) delete env[k];
  const child = spawn(process.execPath, [path.join(dir, 'server', 'index.js')], { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw new Error('Server beendet:\n' + out);
    try { await fetch(BASE + '/'); break; } catch { if (i > 200) throw new Error('Server startet nicht:\n' + out); await sleep(100); }
  }
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  };
  return { stop, dataDir };
}

// Minimaler API-Client (Cookie-Jar + CSRF), wie in test/_server.js
function apiClient() {
  const jar = {};
  const cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  async function call(method, url, body, headers = {}) {
    const res = await fetch(BASE + url, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie(), 'X-CSRF-Token': jar.csrfToken || '', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      jar[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (res.status >= 400 && !url.endsWith('/auth/me')) throw new Error(`${method} ${url} -> ${res.status} ${text}`);
    return json;
  }
  return { jar, call, async login(login, password) { await call('GET', '/api/auth/me'); await call('POST', '/api/auth/login', { login, password }); } };
}

// --- Demo-Dokumente (frei erfunden) -----------------------------------------------------------

const HERO_TEX = String.raw`\documentclass[11pt]{article}
\usepackage[ngerman]{babel}
\usepackage{amsmath}
\title{Das Fadenpendel}
\author{Alice}
\date{}
\begin{document}
\maketitle

\end{document}
`;

const ERRORS_TEX = String.raw`\documentclass[11pt]{article}
\usepackage[ngerman]{babel}
\usepackage{amsmath}
\title{Messprotokoll}
\author{Alice}
\begin{document}
\maketitle

\section{Aufbau}
Ein Pendel der Laenge $l = 1{,}00\,\mathrm{m}$ wird ausgelenkt.

\section{Auswertung}
Die Schwingungsdauer folgt aus
\begin{equation}
  T = 2\pi \sqrt{\frac{l}{g}}
\end{equation}
und ergibt \textbf{zwei Sekunden}.

\section{Fazit}
Die Messung bestaetigt die Formel \foo{recht gut}.

\end{document}
`;

function longTex() {
  const par = (i) => `Absatz ${i}: Beim Fadenpendel haengt eine Masse an einem leichten Faden. Fuer kleine Auslenkungen schwingt sie harmonisch; die Periodendauer haengt nur von der Fadenlaenge und der Erdbeschleunigung ab, nicht von der Masse. Diese Aussage pruefen wir im Versuch fuer mehrere Laengen.\n`;
  let s = String.raw`\documentclass[11pt]{article}
\usepackage[ngerman]{babel}
\usepackage{amsmath}
\title{Schwingungen}
\author{Alice}
\date{}
\begin{document}
\maketitle
`;
  for (let i = 1; i <= 4; i++) s += `\n\\section{Teil ${i}}\n${par(i)}\n${par(i + 10)}\n`;
  s += String.raw`
\section{Ergebnis}
Die Periodendauer ist
\begin{equation}
  T = 2\pi \sqrt{\frac{l}{g}}
\end{equation}
und waechst mit der Wurzel der Laenge.
`;
  for (let i = 5; i <= 7; i++) s += `\n\\section{Teil ${i}}\n${par(i)}\n${par(i + 10)}\n`;
  return s + '\n\\end{document}\n';
}

const COLLAB_TEX = String.raw`\documentclass[11pt]{article}
\usepackage[ngerman]{babel}
\title{Gemeinsamer Bericht}
\begin{document}
\maketitle

\section{Einleitung}
Wir untersuchen das Fadenpendel.

\section{Methode}
Die Laenge wird mit einem Massband gemessen.

\end{document}
`;

// --- Browser-Hilfen -----------------------------------------------------------------------------

// Sichtbarer Mauszeiger (Playwright-Videos zeigen ihn nicht) + Onboarding-Dialog unterdruecken
const CURSOR_SCRIPT = `
localStorage.setItem('latex-ide-onboarding-seen-v1', '1');
localStorage.setItem('latex-ide-layout-mode', window.__layout || 'split');
window.addEventListener('DOMContentLoaded', () => {
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;z-index:2147483647;width:18px;height:18px;margin:-3px 0 0 -3px;border-radius:50%;background:rgba(230,70,50,.55);border:2px solid #fff;box-shadow:0 0 4px rgba(0,0,0,.5);pointer-events:none;left:-50px;top:-50px;transition:transform .08s';
  document.body.appendChild(d);
  addEventListener('mousemove', (e) => { d.style.left = e.clientX + 'px'; d.style.top = e.clientY + 'px'; }, true);
  addEventListener('mousedown', () => { d.style.transform = 'scale(.7)'; }, true);
  addEventListener('mouseup', () => { d.style.transform = ''; }, true);
});`;

class Recorder {
  constructor(browser, tmp) { this.browser = browser; this.tmp = tmp; this.mouse = {}; }

  // Neuer Kontext mit Anmeldung (Cookies aus dem API-Client) und Videoaufnahme
  async open(jar, { width = 1280, height = 720, layout = 'split', video = true } = {}) {
    const ctx = await this.browser.newContext({
      viewport: { width, height }, locale: 'de-DE', colorScheme: 'light',
      ...(video ? { recordVideo: { dir: this.tmp, size: { width, height } } } : {}),
    });
    await ctx.addCookies(Object.entries(jar).map(([name, value]) => ({ name, value, url: BASE })));
    await ctx.addInitScript(`window.__layout = ${JSON.stringify(layout)};` + CURSOR_SCRIPT);
    const page = await ctx.newPage();
    const created = Date.now();
    await page.goto(BASE + '/');
    return { ctx, page, created };
  }
}

async function moveTo(page, locator, opts = {}) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Element ohne Box');
  const x = box.x + (opts.dx ?? box.width / 2), y = box.y + (opts.dy ?? box.height / 2);
  await page.mouse.move(x, y, { steps: 18 });
  return { x, y };
}
async function clickOn(page, locator, opts = {}) {
  await moveTo(page, locator, opts);
  await sleep(250);
  await page.mouse.down(); await sleep(70); await page.mouse.up();
}
// realistisches Tipp-Tempo mit kleinen Schwankungen
async function typeText(page, text, base = 32) {
  for (const ch of text) {
    await page.keyboard.type(ch);
    await sleep(base + Math.random() * 40 + (ch === ' ' ? 30 : 0));
  }
}

async function openProject(page, title) {
  await page.waitForSelector('.project-title');
  await sleep(700);
  await clickOn(page, page.locator('.project-title', { hasText: title }).first());
  await page.waitForSelector('.cm-content');
  await sleep(500);
}

async function compile(page) {
  await clickOn(page, page.locator('#btn-compile'));
}

// Cursor in Zeile n (1-basiert) ans Zeilenende setzen
async function gotoLine(page, n) {
  await page.keyboard.press('Control+Home');
  for (let i = 1; i < n; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
}

// --- Szenen -------------------------------------------------------------------------------------
// Jede Szene liefert { name, videos: [{ file, trim }], ... }; trim = Sekunden, die vorn abgeschnitten werden.

const finish = async (ctx, page, created, mark) => {
  const trim = Math.max(0, (mark - created) / 1000);
  const video = page.video();
  await ctx.close();
  return { file: await video.path(), trim };
};

async function newProject(alice, name, tex) {
  const { projectId } = await alice.call('POST', '/api/projects/create', { name });
  fs.writeFileSync(path.join(dataRoot, 'projects', projectId, 'main.tex'), tex);
  return projectId;
}

const scenes = {
  // 1) Projekt oeffnen, LaTeX tippen (Autovervollstaendigung), kompilieren, PDF erscheint
  async hero(rec, env) {
    await newProject(env.alice, 'Fadenpendel', HERO_TEX);
    const { ctx, page, created } = await rec.open(env.alice.jar);
    await sleep(900);
    const mark = Date.now();
    await openProject(page, 'Fadenpendel');
    await clickOn(page, page.locator('.cm-content'));
    await gotoLine(page, 9);
    await page.keyboard.press('Enter');
    await typeText(page, '\\sec');
    await sleep(700);
    await page.keyboard.press('Tab'); // Autovervollstaendigung -> \section{Titel}
    await sleep(500);
    await typeText(page, 'Einleitung', 60);
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await typeText(page, 'Die Periode ist');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await typeText(page, '\\begin{eq');
    await sleep(700);
    await page.keyboard.press('Tab');
    await sleep(400);
    await typeText(page, 'T = 2\\pi\\sqrt{\\frac{l}{g}}');
    await sleep(700);
    await compile(page);
    await page.waitForSelector('#pdf-container canvas', { timeout: 90000 });
    await sleep(2800);
    return [await finish(ctx, page, created, mark)];
  },

  // 2) Fehler-Panel, Klick springt zur Zeile
  async errors(rec, env) {
    await newProject(env.alice, 'Messprotokoll', ERRORS_TEX);
    const { ctx, page, created } = await rec.open(env.alice.jar);
    await sleep(900);
    const mark = Date.now();
    await openProject(page, 'Messprotokoll');
    await sleep(600);
    await compile(page);
    await page.waitForSelector('#error-badge:not(.hidden)', { timeout: 90000 });
    await sleep(1200);
    await clickOn(page, page.locator('#btn-errors'));
    await page.waitForSelector('.log-card');
    await sleep(1500);
    const card = page.locator('.log-card', { hasText: /foo/ }).first();
    await clickOn(page, card.locator('.log-card-goto'));
    await sleep(2800);
    return [await finish(ctx, page, created, mark)];
  },

  // 3) SyncTeX vorwaerts (Code -> PDF) und rueckwaerts (Doppelklick im PDF -> Code)
  async synctex(rec, env) {
    await newProject(env.alice, 'Schwingungen', longTex());
    const { ctx, page, created } = await rec.open(env.alice.jar);
    await sleep(900);
    await openProject(page, 'Schwingungen');
    await compile(page);
    await page.waitForSelector('#pdf-container canvas', { timeout: 90000 });
    await sleep(2000);
    const mark = Date.now();
    await clickOn(page, page.locator('.cm-content'));
    const eq = (await page.locator('.cm-line', { hasText: 'T = 2' }).count()) ? page.locator('.cm-line', { hasText: 'T = 2' }).first() : null;
    if (eq) await clickOn(page, eq); else await gotoLine(page, 60);
    await sleep(600);
    await clickOn(page, page.locator('#btn-sync-to-pdf'));
    await sleep(2800);
    // rueckwaerts: Doppelklick auf einen Textabsatz im PDF
    const pdf = page.locator('#pdf-container');
    const box = await pdf.boundingBox();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.3, { steps: 20 });
    await sleep(500);
    await page.mouse.dblclick(box.x + box.width * 0.5, box.y + box.height * 0.3);
    await sleep(3000);
    return [await finish(ctx, page, created, mark)];
  },

  // 4) Echtzeit-Kollaboration: Alice und Bob in zwei Fenstern nebeneinander
  async collab(rec, env) {
    const projectId = await newProject(env.alice, 'Gemeinsamer Bericht', COLLAB_TEX);
    const opened = await env.alice.call('POST', '/api/projects/open', { projectId });
    await env.alice.call('POST', '/api/share', { login: 'bob', role: 'editor' }, { 'X-Project-Id': opened.projectId });
    const size = { width: 720, height: 600, layout: 'editor-only' };
    const A = await rec.open(env.alice.jar, size);
    const B = await rec.open(env.bob.jar, size);
    await sleep(900);
    const mark = Date.now();
    await openProject(A.page, 'Gemeinsamer Bericht');
    // Bob sieht das Projekt unter "Geteilt mit mir"
    await B.page.waitForSelector('text=Geteilt mit mir');
    await clickOn(B.page, B.page.locator('text=Geteilt mit mir').first());
    await sleep(600);
    await openProject(B.page, 'Gemeinsamer Bericht');
    for (const p of [A.page, B.page]) await p.waitForSelector('.cm-content');
    await sleep(800);
    // Alice schreibt unter "Einleitung", Bob gleichzeitig unter "Methode"
    await clickOn(A.page, A.page.locator('.cm-content'));
    await gotoLine(A.page, 8);
    await clickOn(B.page, B.page.locator('.cm-content'));
    await gotoLine(B.page, 11);
    await Promise.all([
      typeText(A.page, ' Das Pendel schwingt in der Ebene.'),
      (async () => { await sleep(400); await typeText(B.page, ' Gemessen wird mit Faden und Stoppuhr.', 45); })(),
    ]);
    await sleep(2500);
    return [await finish(A.ctx, A.page, A.created, mark), await finish(B.ctx, B.page, B.created, mark)];
  },
};

// --- ffmpeg -------------------------------------------------------------------------------------

function toGif(ffmpeg, inputs, out, { fps, width, maxColors = 96 }) {
  // inputs: [{ file, trim }] (1 = einzeln, 2 = nebeneinander)
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  for (const i of inputs) args.push('-ss', i.trim.toFixed(2), '-i', i.file);
  const pal = `fps=${fps},scale=${width}:-1:flags=lanczos`;
  const chain = inputs.length === 2 ? `[0:v][1:v]hstack=inputs=2,${pal}` : `[0:v]${pal}`;
  const filter = `${chain},split[a][b];[a]palettegen=max_colors=${maxColors}:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`;
  args.push('-filter_complex', filter, '-loop', '0', out);
  const r = spawnSync(ffmpeg, args, { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('ffmpeg fehlgeschlagen');
}

const LIMIT_MB = { hero: 6, errors: 4, synctex: 4, collab: 4 };

async function main() {
  const wanted = process.argv.slice(2);
  const names = wanted.length ? wanted : Object.keys(scenes);
  for (const n of names) if (!scenes[n]) throw new Error('Unbekannte Szene: ' + n);
  const { chromium } = load('playwright-core');
  const ffmpeg = findFfmpeg();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-demo-video-'));
  log('Server startet auf Port', PORT);
  const srv = await startServer();
  const summary = [];
  let browser;
  try {
    // Demo-Nutzer: Alice (Admin des Wegwerf-Servers), Bob per Einladung
    const alice = apiClient(); await alice.login('alice', PASSWORD);
    const { token } = await alice.call('POST', '/api/admin/invites');
    const bob = apiClient(); await bob.call('GET', '/api/auth/me');
    await bob.call('POST', '/api/auth/register', { token, username: 'bob', email: 'bob@example.test', password: PASSWORD });
    await bob.login('bob', PASSWORD);
    browser = await chromium.launch({ executablePath: findChromium() });
    const rec = new Recorder(browser, tmp);
    for (const name of names) {
      log('Szene', name);
      const vids = await scenes[name](rec, { alice, bob });
      const out = path.join(OUT_DIR, `${name}.gif`);
      const opts = name === 'collab' ? { fps: 12, width: 960 } : { fps: 12, width: 960 };
      toGif(ffmpeg, vids, out, opts);
      const mb = fs.statSync(out).size / 1048576;
      summary.push({ name, mb });
      log(`${name}.gif ${mb.toFixed(2)} MB (Limit ${LIMIT_MB[name]} MB)`);
    }
  } finally {
    if (browser) await browser.close();
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\nZusammenfassung');
  for (const s of summary) console.log(`  ${s.name}.gif  ${s.mb.toFixed(2)} MB  ${s.mb <= LIMIT_MB[s.name] ? 'OK' : 'ZU GROSS'}`);
  if (summary.some((s) => s.mb > LIMIT_MB[s.name])) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exit(1); });
