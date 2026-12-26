// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #256: feste deutsche Fehlertexte, kein absoluter Datenpfad in Antworten, root nur im lokalen Modus.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startServer, client, adminAndUser } = require('./_server');

test('keine Fehlermeldung enthält den Datenpfad, root fehlt im Servermodus', async () => {
  const srv = await startServer();
  test.after(() => srv.stop());
  const { admin } = await adminAndUser(srv, 'erika');
  const created = (await admin.call('POST', '/api/projects/create', { name: 'Fehler' })).body;
  assert.deepStrictEqual(Object.keys(created), ['projectId']);
  const pid = { 'X-Project-Id': created.projectId };
  for (const [url, body] of [
    ['/api/projects/copy', { name: 'Fehler', newName: 'Kopie' }],
    ['/api/projects/rename', { oldName: 'Kopie', newName: 'Kopie2' }],
  ]) assert.deepStrictEqual(Object.keys((await admin.call('POST', url, body)).body), ['projectId'], url);

  const long = 'n'.repeat(400);
  const answers = [];
  for (const [method, url, body] of [
    ['GET', '/api/file?path=nix.tex'],
    ['GET', '/api/file?path=main.tex/nix.tex'],
    ['GET', `/api/file?path=${long}.tex`],
    ['GET', '/api/file?path=a%00b.tex'],
    ['GET', '/api/file?path=../../x.tex'],
    ['GET', '/api/pdf?path=a%00b'],
    ['GET', '/api/raw?path=nix.png'],
    ['POST', '/api/tree/file', { path: 'main.tex/x.tex' }],
    ['POST', '/api/tree/folder', { path: long }],
    ['POST', '/api/file/convert-utf8', { path: 'nix.tex' }],
    ['POST', '/api/history/restore', { id: 'x', file: 'a\u0000.tex' }],
  ]) {
    const r = await admin.call(method, url, body, pid);
    assert.ok(r.status >= 400, `${url}: ${r.status} ${r.text}`);
    const flat = r.text.replace(/\\+/g, '/').toLowerCase();
    assert.ok(!flat.includes(srv.dataDir.replace(/\\/g, '/').toLowerCase()) && !/\bE[A-Z]{3,}:/.test(r.text), `${url}: ${r.text}`);
    answers.push(r.body && r.body.error);
  }
  assert.strictEqual(answers[0], 'Datei nicht gefunden.');
  assert.strictEqual(answers[4], 'Pfad liegt außerhalb des Projekts.');
  // Wortzahl braucht kein Kompilat mehr (#271); ohne Quelle bleibt die Meldung pfadfrei.
  fs.rmSync(path.join(srv.dataDir, 'projects', created.projectId, 'main.tex'));
  const count = await admin.call('GET', '/api/wordcount', undefined, pid);
  assert.ok(count.status === 404 && !count.text.includes('main.tex'), count.text);

  // alte Clients: absoluter root beim Öffnen geht weiter
  const open = await admin.call('POST', '/api/projects/open', { root: path.join(srv.dataDir, 'projects', created.projectId) });
  assert.strictEqual(open.status, 200, open.text);
});

test('im lokalen Modus bleibt root in der Antwort', async () => {
  const srv = await startServer({ LOCAL_MODE: '1', LOCAL_NO_BROWSER: '1', LOCAL_IDLE_MS: '600000' });
  test.after(() => srv.stop());
  for (let i = 0; i < 50 && !fs.existsSync(path.join(srv.dataDir, '.launch-key')); i++) await new Promise((r) => setTimeout(r, 100));
  const c = client(srv.base, srv.localKey());
  await c.call('GET', '/api/auth/me');
  const created = (await c.call('POST', '/api/projects/create', { name: 'Lokal' })).body;
  assert.strictEqual(path.basename(created.root), 'Lokal');
});
