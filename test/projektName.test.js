// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #262: names are capped at 100 characters; a typo `..` is no traversal warning.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startServer, adminAndUser, rootOf } = require('./_server');

let srv;
test.before(async () => {
  srv = await startServer();
});
test.after(() => srv && srv.stop());

const auditLog = () => {
  const files = fs.readdirSync(srv.dataDir, { recursive: true }).filter((f) => /audit/i.test(f));
  return files.map((f) => fs.readFileSync(path.join(srv.dataDir, f), 'utf8')).join('');
};
const traversals = () => (auditLog().match(/path_traversal_attempt/g) || []).length;

test('100 Zeichen gehen, 101 ergeben 400 ohne Serverpfad', async () => {
  const { user } = await adminAndUser(srv);
  assert.strictEqual((await user.call('POST', '/api/projects/create', { name: 'a'.repeat(100) })).status, 200);
  for (const name of ['b'.repeat(101), 'b'.repeat(300), '€'.repeat(90)]) {
    const r = await user.call('POST', '/api/projects/create', { name });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /zu lang/);
    assert.ok(!r.body.error.includes(srv.dataDir));
  }
  for (const [url, body] of [
    ['/api/projects/rename', { oldName: 'a'.repeat(100), newName: 'c'.repeat(101) }],
    ['/api/projects/copy', { name: 'a'.repeat(100), newName: 'c'.repeat(101) }],
  ]) assert.match((await user.call('POST', url, body)).body.error, /zu lang/, url);

  // Bestehendes Projekt mit längerem Namen: öffnen und umbenennen geht weiter.
  const long = 'x'.repeat(130);
  const short = rootOf(srv, (await user.call('POST', '/api/projects/create', { name: 'alt' })).body);
  const longRoot = path.join(path.dirname(short), long);
  fs.renameSync(short, longRoot);
  assert.strictEqual((await user.call('POST', '/api/projects/open', { root: longRoot })).status, 200);
  assert.strictEqual((await user.call('POST', '/api/projects/rename', { oldName: long, newName: 'kurz' })).status, 200);
});

test('".." ist ein Tippfehler ohne Warnung, "../x" wird weiter gemeldet', async () => {
  const { user } = await adminAndUser(srv, 'carol');
  const before = traversals();
  assert.strictEqual((await user.call('POST', '/api/projects/create', { name: '..' })).status, 400);
  assert.strictEqual((await user.call('POST', '/api/projects/rename', { oldName: 'gibtsnicht', newName: '..' })).status, 400);
  assert.strictEqual(traversals(), before);
  assert.strictEqual((await user.call('POST', '/api/projects/create', { name: '../x' })).status, 400);
  assert.strictEqual(traversals(), before + 1);
});
