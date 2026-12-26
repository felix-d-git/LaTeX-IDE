// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #259: compile cache clearing, zip errors, logout sockets, mail settings, .env password, big files,
// release check, quota on UTF-8 conversion, leftover copy folders.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { startServer, client, adminAndUser, rootOf, ADMIN_PASSWORD } = require('./_server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookieOf = (c) => Object.entries(c.jar).map(([k, v]) => `${k}=${v}`).join('; ');

// Preloaded into the server: a slow fake compiler, a counted failing GitHub and an archiver that breaks.
const STUB = `
const Module = require('module');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const load = Module._load;
let patched = false;
Module._load = function (request, ...rest) {
  const out = load.call(this, request, ...rest);
  if (request === './lib/compile') {
    out.compile = async (root, main, settings, outRel) => {
      await new Promise((r) => setTimeout(r, 1500));
      fs.mkdirSync(path.join(root, outRel), { recursive: true });
      fs.writeFileSync(path.join(root, outRel, 'spaet.aux'), 'x');
      return { success: false, log: '', errors: [], warnings: [], pdfPath: null };
    };
  }
  if (request === 'archiver' && !patched) {
    patched = true;
    const real = out.ZipArchive.prototype.directory;
    out.ZipArchive.prototype.directory = function (dir, ...args) {
      if (dir.includes('sofort')) {
        this.finalize = () => setImmediate(() => this.emit('error', new Error('boom')));
        return this;
      }
      if (dir.includes('spaeter')) {
        this.append(crypto.randomBytes(8 * 1024 * 1024), { name: 'gross.bin' });
        this.once('data', () => setImmediate(() => this.emit('error', new Error('boom'))));
        return this;
      }
      return real.call(this, dir, ...args);
    };
  }
  return out;
};
const realFetch = global.fetch;
global.fetch = (url, opts) => {
  if (!String(url).startsWith('https://api.github.com/')) return realFetch(url, opts);
  console.log('GITHUB-FETCH');
  return Promise.resolve({ ok: false, status: 403 });
};
`;

let srv;
let admin;
test.before(async () => {
  let stub;
  const env = { USER_QUOTA_MB: '1' };
  srv = await startServer(env, {
    prepare: (dir) => {
      stub = path.join(dir, 'stub.js');
      fs.writeFileSync(stub, STUB);
      env.NODE_OPTIONS = `--require "${stub.replace(/\\/g, '/')}"`;
    },
  });
  admin = client(srv.base);
  await admin.login('admin', ADMIN_PASSWORD);
});
test.after(() => srv && srv.stop());

async function project(c, name, files = { 'main.tex': '\\documentclass{article}\n' }) {
  const root = rootOf(srv, (await c.call('POST', '/api/projects/create', { name })).body);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), content);
  await c.call('POST', '/api/projects/open', { root });
  return root;
}

test('clear-cache wartet auf den laufenden Lauf und löscht auch dessen Ausgaben', async () => {
  const root = await project(admin, 'cache');
  let compiled = false;
  const run = admin.call('POST', '/api/compile').then((r) => { compiled = true; return r; });
  await sleep(300);
  const clear = await admin.call('POST', '/api/compile/clear-cache');
  assert.strictEqual(clear.status, 200);
  await sleep(100);
  assert.ok(compiled, 'geleert, während der Lauf noch lief');
  await run;
  const out = path.join(root, '.latex-ide-out');
  const left = fs.existsSync(out) ? fs.readdirSync(out, { recursive: true }).filter((f) => String(f).endsWith('spaet.aux')) : [];
  assert.deepStrictEqual(left, []);
});

test('ZIP-Fehler: vor Beginn JSON, danach Verbindungsabbruch', async () => {
  const get = () => fetch(`${srv.base}/api/download/zip`, { headers: { Cookie: cookieOf(admin) } });
  await project(admin, 'sofort');
  const early = await get();
  assert.strictEqual(early.status, 500);
  assert.match((await early.json()).error, /ZIP konnte nicht/);
  await project(admin, 'spaeter');
  const late = await get();
  assert.strictEqual(late.status, 200);
  await assert.rejects(late.arrayBuffer(), 'abgebrochener Download sah vollständig aus');
});

test('Abmelden schließt nur die WebSockets dieser Sitzung', async () => {
  const other = client(srv.base);
  await other.login('admin', ADMIN_PASSWORD);
  const open = async (c) => {
    const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws`, { headers: { Cookie: cookieOf(c) } });
    const state = { ws, closed: null };
    ws.on('close', (code) => (state.closed = code));
    await new Promise((r, j) => ws.on('open', r).on('error', j));
    ws.send('{"type":"ping"}');
    await new Promise((r) => ws.once('message', r));
    return state;
  };
  const here = client(srv.base);
  await here.login('admin', ADMIN_PASSWORD);
  const mine = await open(here);
  const theirs = await open(other);
  await here.call('POST', '/api/auth/logout');
  await sleep(300);
  assert.strictEqual(mine.closed, 1008);
  assert.strictEqual(theirs.closed, null);
  theirs.ws.close();
});

test('Mail-Einstellungen: bei 400 wird nichts gespeichert', async () => {
  assert.strictEqual((await admin.call('PUT', '/api/admin/mail', { smtp: { host: 'smtp.example.test', port: 587 } })).status, 200);
  assert.strictEqual((await admin.call('PUT', '/api/admin/mail', { smtp: { host: '' }, verifyMode: 'mail' })).status, 400);
  assert.strictEqual((await admin.call('GET', '/api/admin/mail')).body.smtp.host, 'smtp.example.test');
  await admin.call('PUT', '/api/admin/mail', { smtp: { host: '' } });
});

test('/api/file: sehr große Datei wird abgelehnt, Rohansicht liefert sie', async () => {
  await project(admin, 'gross', { 'gross.log': Buffer.alloc(21 * 1024 * 1024, 'a'), 'klein.tex': 'ok' });
  const r = await admin.call('GET', '/api/file?path=gross.log');
  assert.strictEqual(r.status, 413);
  assert.match(r.body.error, /zu groß/);
  assert.strictEqual((await admin.call('GET', '/api/file?path=klein.tex')).body.content, 'ok');
  const raw = await fetch(`${srv.base}/api/raw?path=gross.log`, { headers: { Cookie: cookieOf(admin) } });
  assert.strictEqual((await raw.arrayBuffer()).byteLength, 21 * 1024 * 1024);
});

test('Update-Prüfung merkt sich einen Fehler', async () => {
  const calls = () => srv.log().split('GITHUB-FETCH').length - 1;
  assert.match((await admin.call('GET', '/api/admin/update')).body.error, /403/);
  await sleep(100);
  const first = calls();
  assert.match((await admin.call('GET', '/api/admin/update')).body.error, /403/);
  await sleep(100);
  assert.strictEqual(calls(), first);
});

test('UTF-8-Umwandlung prüft das Kontingent', async () => {
  const { user } = await adminAndUser(srv);
  const root = await project(user, 'latin', { 'alt.tex': Buffer.alloc(700 * 1024, 0xe4) }); // wächst auf 1,4 MB
  const r = await user.call('POST', '/api/file/convert-utf8', { path: 'alt.tex' });
  assert.strictEqual(r.status, 413);
  assert.strictEqual(fs.statSync(path.join(root, 'alt.tex')).size, 700 * 1024);
});

test('Serverstart entfernt ADMIN_PASSWORD aus der .env und liegengebliebene Kopien', async () => {
  let dir;
  const s = await startServer({ ADMIN_PASSWORD: undefined }, {
    prepare: (d) => {
      dir = d;
      fs.writeFileSync(path.join(d, '.env'), 'SESSION_SECRET=abc\r\nADMIN_PASSWORD="env-geheim-passwort"\r\nTRUST_PROXY=1\r\n');
      const pd = path.join(d, 'data', 'projects');
      for (const p of ['.copy-0123456789abcdef', '.copy-von-hand', 'users/u1/.copy-00112233445566ff', 'echt']) {
        fs.mkdirSync(path.join(pd, p), { recursive: true });
        fs.writeFileSync(path.join(pd, p, 'a.tex'), 'x');
      }
      fs.mkdirSync(path.join(d, 'ziel'));
      fs.writeFileSync(path.join(d, 'ziel', 'a.tex'), 'x');
      fs.symlinkSync(path.join(d, 'ziel'), path.join(pd, '.copy-fedcba9876543210'), 'junction');
    },
  });
  try {
    await client(s.base).login('admin', 'env-geheim-passwort');
    assert.strictEqual(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SESSION_SECRET=abc\r\nADMIN_PASSWORD=\r\nTRUST_PROXY=1\r\n');
    const pd = path.join(dir, 'data', 'projects');
    const has = (p) => fs.existsSync(path.join(pd, p));
    assert.ok(!has('.copy-0123456789abcdef') && !has('users/u1/.copy-00112233445566ff'));
    assert.ok(has('.copy-von-hand/a.tex') && has('echt/a.tex') && has('.copy-fedcba9876543210/a.tex'));
  } finally {
    await s.stop();
  }
});
