// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Desktop-App: Speichern vor dem Beenden (#279), belegter Port (#278), Update (#277), Lizenzhinweise (#257).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { createSaver, guardQuit, guardSessionEnd } = require('../desktop/lib/quit');
const { isOwnServer } = require('../desktop/lib/running');
const { installUpdate } = require('../desktop/lib/update');
const { startServer } = require('./_server');

const REPO = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 30));

function fakeApp(log) {
  const app = new EventEmitter();
  app.exit = () => log.push('exit');
  app.quitNow = () => app.emit('before-quit', { preventDefault: () => log.push('angehalten') });
  return app;
}

test('before-quit: anhalten, speichern, dann erst beenden (#279)', async () => {
  const log = [];
  const app = fakeApp(log);
  guardQuit(app, createSaver({ flush: async () => (await tick(), log.push('gespeichert'), []), confirm: () => assert.fail('keine Warnung') }));
  app.quitNow();
  assert.deepStrictEqual(log, ['angehalten']);
  await tick();
  await tick();
  assert.deepStrictEqual(log, ['angehalten', 'gespeichert', 'exit']);
});

test('before-quit: Schreibfehler fragt nach, Zeitgrenze greift (#279)', async () => {
  const log = [];
  const app = fakeApp(log);
  const asked = [];
  guardQuit(app, createSaver({ flush: async () => ['p/main.tex'], confirm: async (f) => (asked.push(...f), false) }));
  app.quitNow();
  await tick();
  assert.deepStrictEqual(asked, ['p/main.tex']);
  assert.ok(!log.includes('exit'), 'bleibt offen');
  const hang = createSaver({ flush: () => new Promise(() => {}), confirm: async (f) => f[0], ms: 20 });
  assert.match(await hang(), /Zeitüberschreitung/);
});

test('Windows-Sitzungsende schreibt offene Eingaben sofort (#282)', () => {
  const win = new EventEmitter();
  let n = 0;
  guardSessionEnd(win, async () => n++);
  win.emit('query-session-end', {});
  assert.strictEqual(n, 1, 'synchron, ohne auf einen Tick zu warten');
  win.emit('session-end', {});
  assert.strictEqual(n, 2);
  assert.match(read('desktop/main.js'), /guardSessionEnd\(win, flushLocal\)/);
});

test('server/index.js stellt flushAll bereit, main.js nutzt es auch beim Update (#279)', () => {
  assert.match(read('server/index.js'), /module\.exports = \{ flushAll \};/);
  assert.match(read('desktop/main.js'), /guardQuit\(app, save/);
  assert.match(read('desktop/main.js'), /installUpdate\(\{\s*save,/);
});

test('Update: laden, speichern, starten; Fehler nach der Bestätigung werden gemeldet (#277)', async () => {
  const log = [];
  const showError = (t) => log.push(t);
  assert.strictEqual(await installUpdate({ download: async () => (log.push('download'), 'x.exe'), save: async () => (log.push('save'), true), launch: async (f) => log.push(`launch ${f}`), showError }), true);
  assert.deepStrictEqual(log, ['download', 'save', 'launch x.exe']);
  log.length = 0;
  assert.strictEqual(await installUpdate({ save: () => assert.fail('Download schlug fehl'), download: async () => { throw new Error('Prüfsumme falsch'); }, showError }), false);
  assert.match(log[0], /Prüfsumme falsch/);
  assert.strictEqual(await installUpdate({ download: async () => 'x.exe', save: async () => false, launch: () => assert.fail('nicht starten'), showError }), false);
  assert.match(read('desktop/main.js'), /dialog\.showErrorBox\('LaTeX-IDE', tx\(t,/);
});

test('Installer: stiller Lauf installiert nie TeX (#277)', () => {
  const run = read('installer/windows/LatexIDE.iss').split('[Run]')[1].split('[Code]')[0];
  const tex = run.split(/\r?\nFilename: /).filter((e) => e.includes('install-texlive.ps1'));
  assert.strictEqual(tex.length, 1);
  assert.match(tex[0], /Flags:[^\n]*\bskipifsilent\b/);
});

test('Lizenzhinweise nennen die Node.js-Version (#257)', () => {
  for (const f of ['installer/LICENSES-INSTALLER.txt', 'installer/windows/LICENSES-INSTALLER-en.txt']) assert.match(read(f), /Node\.js \{\{NODE\}\}/, f);
  assert.match(read('installer/build-release.ps1'), /\.Replace\('\{\{NODE\}\}', \$NodeVersion\)/);
});

// Unter Electron darf ein belegter Port nicht still mit Code 0 enden (#278).
for (const [name, file] of [['Desktop-Proxy', 'desktop.js'], ['Lokalmodus', 'index.js']]) {
  test(`belegter Port unter Electron wird gemeldet: ${name} (#278)`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-port-'));
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const env = {
      ...process.env, PORT: String(blocker.address().port), LIDE_ELECTRON: '1', LOCAL_NO_BROWSER: '1',
      LATEX_IDE_DATA: dir, DATA_DIR: dir, LATEX_IDE_LOCAL: path.join(dir, 'local'),
      ...(file === 'index.js' ? { LOCAL_MODE: '1' } : { REMOTE_URL: 'http://127.0.0.1:9' }),
    };
    for (const k of ['DATA_KEY', 'VAULT_DIR']) delete env[k];
    const code = `process.on('lide-listen-error', (e) => { console.log(e.code); process.exit(7); });
      require(${JSON.stringify(path.join(REPO, 'server', file))});`;
    const child = spawn(process.execPath, ['-e', code], { env, cwd: dir, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 20000);
    const status = await new Promise((r) => child.once('exit', r));
    clearTimeout(timer);
    blocker.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    assert.strictEqual(status, 7, out);
    assert.match(out, /EADDRINUSE/);
  });
}

test('laufende eigene App wird am Start-Schlüssel erkannt, ein fremdes Programm nicht (#278)', async () => {
  const srv = await startServer({ LOCAL_MODE: '1', LOCAL_NO_BROWSER: '1' });
  try {
    assert.strictEqual(await isOwnServer(srv.port, srv.localKey()), true);
    assert.strictEqual(await isOwnServer(srv.port, 'f'.repeat(64)), false);
  } finally {
    await srv.stop();
  }
});
