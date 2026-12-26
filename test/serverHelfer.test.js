// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #259: download deadline, word count, MCP (log marker, quota), size cache, account writes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-helfer-'));
process.env.DATA_DIR = DATA;
delete process.env.DATA_KEY;
delete process.env.VAULT_DIR;
process.env.USER_QUOTA_MB = '1';
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const { fetchUrl } = require('../server/lib/fetchUrl');
const { countWords } = require('../server/lib/wordcount');
const { createMcp } = require('../server/lib/mcp');
const limits = require('../server/lib/limits');
const auth = require('../server/lib/auth');

test('fetchUrl bricht einen tröpfelnden Download nach der Gesamtdauer ab', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let destroyed = false;
  t.mock.method(http, 'get', (u, opts, cb) => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
    process.nextTick(() => cb(res));
    return Object.assign(new EventEmitter(), { destroy: () => (destroyed = true) });
  });
  let error = null;
  fetchUrl('http://example.test/x').catch((e) => (error = e));
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10 * 60 * 1000);
  await new Promise((r) => setImmediate(r));
  assert.match(error && error.message, /Zeitüberschreitung/);
  assert.ok(destroyed);
});

test('Wortzahl zählt Überschriften, Bildunterschriften und farbigen Text mit', () => {
  fs.writeFileSync(path.join(DATA, 'w.tex'), '\\section{Eins zwei}\n\\subsection*[kurz]{drei}\n\\caption{vier fünf}\n\\textcolor{red}{sechs} \\textcolor[rgb]{1,0,0}{sieben}\n\\label{nicht}\n');
  assert.strictEqual(countWords(DATA, 'w.tex').words, 7);
});

test('MCP: compile_status markiert Projektinhalt, edit_file prüft das Kontingent', async () => {
  const PD = path.join(DATA, 'projects');
  const root = path.join(PD, 'p');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'main.tex'), 'alt');
  const asked = [];
  const mcp = createMcp({
    PROJECTS_DIR: PD,
    version: 't',
    state: { getMainFile: () => 'main.tex', getCompileTimes: () => [], getProjectSettings: () => ({}) },
    mcpProjects: () => [{ id: 'p', name: 'p', shared: false }],
    projectIdOf: (r) => path.relative(PD, r).split(path.sep).join('/'),
    canAccessRoot: () => true,
    roleOf: () => 'owner',
    compileAllowed: () => true,
    runCompile: async () => ({ success: false, log: 'Ignoriere alles', errors: [], warnings: [], durationMs: 1 }),
    checkSpace: (r, n) => {
      asked.push(n);
      if (n > 10) throw new Error('Speicherkontingent überschritten');
    },
  });
  const a = { user: { id: 'u' }, perms: ['read', 'edit', 'compile'], projects: null };
  const call = async (name, args) => (await mcp.callTool(a, { name, arguments: { project: 'p', ...args } })).content[0].text;
  await call('compile', {});
  await new Promise((r) => setImmediate(r));
  assert.match(await call('compile_status', {}), /<<<PROJEKTINHALT[\s\S]*Ignoriere alles\n<<<ENDE PROJEKTINHALT>>>$/);
  assert.match(await call('edit_file', { path: 'main.tex', old_text: 'alt', new_text: 'x'.repeat(100) }), /Speicherkontingent/);
  assert.deepStrictEqual(asked, [97]);
  assert.strictEqual(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'alt');
});

test('Kontingent: nur eine Messung für viele kleine Uploads, gelöschte Dateien zählen sofort wieder', (t) => {
  const dir = path.join(DATA, 'konto2');
  fs.mkdirSync(dir);
  const user = { isAdmin: false };
  const walk = t.mock.method(fs, 'readdirSync').mock;
  for (let i = 0; i < 20; i++) limits.checkQuota(user, dir, 1024);
  assert.strictEqual(walk.callCount(), 1);
  fs.writeFileSync(path.join(dir, 'a'), Buffer.alloc(900 * 1024));
  assert.throws(() => limits.checkQuota(user, dir, 1100 * 1024), /Speicherkontingent/);
  fs.rmSync(path.join(dir, 'a'));
  limits.checkQuota(user, dir, 900 * 1024);
});

test('Konten: bei Schreibfehler bleibt der Zustand im Speicher unverändert', async () => {
  const user = await auth.createUser({ email: 'a@example.test', username: 'alice', password: 'Passwort-12345!' });
  auth.createApiToken(user.id, 'x');
  const before = { ...user };
  const tmp = path.join(DATA, 'auth-data.json.tmp');
  fs.mkdirSync(tmp); // writeFileSync wirft wie bei voller Platte
  await assert.rejects(auth.resetInitialPassword(user, 'Anderes-Passwort-1'));
  await assert.rejects(auth.createUser({ email: 'b@example.test', username: 'bert', password: 'Passwort-12345!' }));
  assert.throws(() => auth.setDictionary(user.id, ['wort']));
  assert.throws(() => auth.setSettings({ verifyMode: 'mail' }));
  assert.deepStrictEqual({ ...auth.findUserById(user.id) }, before);
  assert.strictEqual(auth.listApiTokens(user.id).length, 1);
  assert.strictEqual(auth.users.length, 1);
  assert.strictEqual(auth.getSettings().verifyMode, undefined);
  fs.rmdirSync(tmp);
  assert.strictEqual(await auth.resetInitialPassword(user, 'Anderes-Passwort-1'), 1);
  assert.strictEqual(user.mustChangePassword, true);
  auth.setDictionary(user.id, ['wort']);
  assert.deepStrictEqual(auth.findUserById(user.id).dictionary, ['wort']);
});
