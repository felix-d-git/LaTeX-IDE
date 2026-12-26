// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #282: Desktop-Routen (Update, Spiegel-Download, Anmeldung), launchKey und preload.
// Der Desktop-Proxy läuft aus einer Kopie im Temp-Ordner; child_process.spawn ist ersetzt: nie startet ein Installer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const Module = require('module');
const { spawn } = require('child_process');
const launchKey = require('../server/lib/launchKey');
const { isIgnored } = require('../server/lib/fsTree');

const REPO = path.join(__dirname, '..');
const PAYLOAD = Buffer.from('Platzhalter, kein Programm');
const TOKEN = 'lide_test';

// Läuft vor desktop.js im Kindprozess.
const STUB = `
const fs = require('fs');
const cp = require('child_process');
const { EventEmitter } = require('events');
Object.defineProperty(process, 'platform', { value: 'win32' }); // nie der macOS-Weg (ersetzt App-Dateien)
cp.execFileSync = () => { throw new Error('im Test verboten'); };
cp.spawn = (cmd, args) => {
  const child = new EventEmitter();
  child.unref = () => {};
  fs.appendFileSync(process.env.SPAWN_LOG, JSON.stringify([cmd, args]) + '\\n');
  setImmediate(() => {
    if (fs.existsSync(process.env.SPAWN_FAIL)) child.emit('error', Object.assign(new Error('spawn ' + cmd + ' EACCES'), { code: 'EACCES' }));
    else child.emit('spawn');
  });
  return child;
};
const write = fs.writeFileSync;
fs.writeFileSync = function (f, data, ...rest) {
  if (Buffer.isBuffer(data) && data.toString().startsWith('ABBRUCH')) {
    write.call(this, f, data.subarray(0, 4));
    throw new Error('Schreiben abgebrochen');
  }
  return write.call(this, f, data, ...rest);
};
`;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const until = async (fn, what) => {
  for (let i = 0; i < 150; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(what);
};

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-route-'));
  const data = path.join(dir, 'data');
  const local = path.join(dir, 'local');
  const spawnLog = path.join(dir, 'spawn.log');
  const spawnFail = path.join(dir, 'spawn.fail');
  fs.cpSync(path.join(REPO, 'server'), path.join(dir, 'server'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(dir, 'package.json'));
  fs.writeFileSync(path.join(dir, 'stub.js'), STUB);
  fs.mkdirSync(data);
  fs.mkdirSync(path.join(local, 'Thesis'), { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ token: TOKEN }));

  const events = { manifests: 0, uploads: [] };
  const remote = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (body, headers = {}) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-latex-ide': '1', ...headers });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    if (u.pathname === '/api/desktop/release') return send({ version: '99.0.0', windows: true });
    if (u.pathname === '/api/desktop/download/windows') return send(PAYLOAD, { 'x-content-sha256': crypto.createHash('sha256').update(PAYLOAD).digest('hex') });
    if (u.pathname === '/api/collab/owned') return send({ projects: [{ name: 'Thesis', projectId: 'Thesis' }] });
    if (u.pathname === '/api/collab/manifest') {
      events.manifests++;
      const shared = u.searchParams.get('pid') === 'Shared';
      return send({ projectId: shared ? 'Shared' : 'Thesis', mainFile: 'main.tex', settings: {}, files: shared ? [{ path: 'main.tex', sha1: 'x' }] : [] });
    }
    if (u.pathname === '/api/raw') return send(Buffer.from('ABBRUCH mitten im Schreiben'));
    if (u.pathname === '/api/collab/raw' && req.method === 'PUT') {
      events.uploads.push({ path: u.searchParams.get('path'), beforeSpawn: !fs.existsSync(spawnLog) });
      req.resume();
      return req.on('end', () => send({ ok: true }));
    }
    send({});
  });
  await new Promise((r) => remote.listen(0, '127.0.0.1', r));
  const remoteUrl = `http://127.0.0.1:${remote.address().port}`;
  const port = await freePort();
  const env = {
    ...process.env, PORT: String(port), LATEX_IDE_DATA: data, LATEX_IDE_LOCAL: local, REMOTE_URL: remoteUrl, LOCAL_NO_BROWSER: '1',
    NODE_PATH: path.join(REPO, 'node_modules'), TEMP: dir, TMP: dir, TMPDIR: dir, SPAWN_LOG: spawnLog, SPAWN_FAIL: spawnFail,
  };
  delete env.LIDE_ELECTRON;
  const child = spawn(process.execPath, ['-r', path.join(dir, 'stub.js'), path.join(dir, 'server', 'desktop.js')], { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    remote.closeAllConnections();
    await new Promise((r) => remote.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await until(() => launchKey.read(data), `Desktop startet nicht:\n${log}`);
  const base = `http://localhost:${port}`;
  const cookie = `lideLocal=${launchKey.read(data)}; csrfToken=t`;
  const call = (url, { method = 'GET', headers = {} } = {}) =>
    fetch(base + url, { method, redirect: 'manual', headers: { cookie, 'x-csrf-token': 't', ...headers } });
  return { data, local, events, spawnLog, spawnFail, child, call, base, port, remoteUrl };
}

test('Update-Installation: Startfehler wird gemeldet, App läuft weiter; danach sichern, starten, beenden (#282)', async (t) => {
  const d = await setup(t);
  await until(() => d.events.manifests, 'Start-Abgleich fehlt');
  assert.strictEqual((await d.call('/api/desktop/update/install', { method: 'POST' })).status, 400, 'kein Update bekannt');
  assert.strictEqual((await (await d.call('/api/desktop/update')).json()).available, true);

  fs.writeFileSync(d.spawnFail, '');
  const failed = await d.call('/api/desktop/update/install', { method: 'POST' });
  assert.strictEqual(failed.status, 502);
  assert.match((await failed.json()).error, /konnte nicht gestartet werden \(EACCES\)/);
  await new Promise((r) => setTimeout(r, 1000));
  assert.strictEqual(d.child.exitCode, null, 'App läuft weiter');
  assert.strictEqual((await d.call('/api/desktop/info')).status, 200);

  fs.rmSync(d.spawnFail);
  fs.rmSync(d.spawnLog);
  fs.writeFileSync(path.join(d.local, 'Thesis', 'neu.tex'), 'noch nicht übertragen');
  const ok = await d.call('/api/desktop/update/install', { method: 'POST' });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(d.events.uploads, [{ path: 'neu.tex', beforeSpawn: true }]);
  const [[cmd, args]] = fs.readFileSync(d.spawnLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.match(cmd, /LatexIDE-Setup-99\.0\.0\.exe$/);
  assert.deepStrictEqual(args, ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART']);
  await until(() => d.child.exitCode !== null, 'App beendet sich nicht');
});

test('Spiegel: abgebrochener Download hinterlässt weder halbe noch temporäre Datei (#282)', async (t) => {
  const d = await setup(t);
  const r = await d.call('/api/compile', { method: 'POST', headers: { 'x-project-id': 'Shared' } });
  assert.strictEqual(r.status, 500);
  assert.deepStrictEqual(fs.readdirSync(path.join(d.data, 'mirror', 'Shared')), []);
  assert.ok(isIgnored('.latex-ide-part-0a1b.tmp'), 'auch nach hartem Abbruch nie im Dateibaum');
});

test('/desktop/login und /desktop-callback: state nur einmal, Token geprüft (#282)', async (t) => {
  const d = await setup(t);
  const config = () => JSON.parse(fs.readFileSync(path.join(d.data, 'config.json'), 'utf8'));
  const login = async () => {
    const r = await d.call('/desktop/login');
    assert.strictEqual(r.status, 302);
    const to = new URL(r.headers.get('location'));
    assert.strictEqual(to.origin, d.remoteUrl);
    assert.strictEqual(to.searchParams.get('desktop'), String(d.port));
    assert.match(to.searchParams.get('state'), /^[0-9a-f]{32}$/);
    return to.searchParams.get('state');
  };
  // der Rückweg kommt ohne Cookie (Cross-Site-Navigation)
  const back = (q) => fetch(`${d.base}/desktop-callback?${new URLSearchParams(q)}`);
  assert.strictEqual((await fetch(`${d.base}/desktop/login`, { redirect: 'manual' })).status, 403, 'Login nur mit Start-Schlüssel');
  assert.strictEqual((await back({ token: 'lide_neu', state: 'erfunden' })).status, 400);
  assert.strictEqual((await back({ token: 'fremd', state: await login() })).status, 400);
  assert.strictEqual(config().token, TOKEN, 'unverändert');
  const state = await login();
  assert.strictEqual((await back({ token: 'lide_neu', state })).status, 200);
  assert.strictEqual(config().token, 'lide_neu');
  assert.strictEqual((await back({ token: 'lide_boese', state })).status, 400, 'state verbraucht');
  assert.strictEqual(config().token, 'lide_neu');
});

test('launchKey: speichern, lesen, Cookie prüfen (#282)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.strictEqual(launchKey.read(dir), null);
  const key = launchKey.generate();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(launchKey.generate(), key);
  launchKey.save(path.join(dir, 'neu'), 'alt');
  launchKey.save(path.join(dir, 'neu'), key);
  assert.strictEqual(launchKey.read(path.join(dir, 'neu')), key);
  const req = (cookie) => ({ headers: { cookie } });
  assert.strictEqual(launchKey.hasCookie(req(`a=1; lideLocal=${key}`), key), true);
  for (const c of [undefined, 'lideLocal=falsch', `xlideLocal=${key}`]) assert.strictEqual(launchKey.hasCookie(req(c), key), false, c);
});

test('preload: nur lideDesktop mit festem IPC-Kanal (#282)', (t) => {
  const exposed = {};
  const sent = [];
  const load = Module._load;
  t.after(() => (Module._load = load));
  Module._load = function (name, ...rest) {
    if (name !== 'electron') return load.call(this, name, ...rest);
    return { contextBridge: { exposeInMainWorld: (k, v) => (exposed[k] = v) }, ipcRenderer: { invoke: (...a) => sent.push(a) } };
  };
  require('../desktop/preload');
  assert.deepStrictEqual(Object.keys(exposed), ['lideDesktop']);
  assert.deepStrictEqual(Object.keys(exposed.lideDesktop), ['shell', 'mcp']);
  exposed.lideDesktop.mcp('list', 1);
  assert.deepStrictEqual(sent, [['mcp-stdio', 'list', 1]]);
});
