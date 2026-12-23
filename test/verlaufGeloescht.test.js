// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #266: Dateien eines alten Stands, die es nicht mehr gibt, im Verlauf zeigen und wiederherstellen.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const esbuild = require('esbuild');
const { startServer, adminAndUser, rootOf } = require('./_server');

test('Verlaufsbaum ergänzt gelöschte Dateien samt Ordnern und markiert sie', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-hv-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'bundle.mjs');
  await esbuild.build({ entryPoints: [path.join(__dirname, '../client/src/historyView.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  const { withDeleted } = await import(pathToFileURL(out).href);

  const tree = [{ type: 'file', name: 'main.tex', path: 'main.tex' }];
  const shown = withDeleted(tree, ['main.tex', 'kap/eins.tex']);
  assert.deepStrictEqual(shown.map((n) => [n.path, !!n.deleted]), [['kap', true], ['main.tex', false]]);
  assert.deepStrictEqual(shown[0].children.map((n) => [n.path, n.deleted]), [['kap/eins.tex', true]]);
  assert.strictEqual(tree.length, 1, 'Original bleibt unverändert');
  assert.deepStrictEqual(withDeleted(tree, undefined), tree);
});

test('Gelöschte Datei aus altem Stand ansehen und wiederherstellen', async () => {
  const srv = await startServer();
  test.after(() => srv.stop());
  const { admin, user } = await adminAndUser(srv);
  const root = rootOf(srv, (await admin.call('POST', '/api/projects/create', { name: 'Verlauf' })).body);
  await admin.call('POST', '/api/projects/open', { root });
  const abs = path.join(root, 'kap', 'tief', 'eins.tex');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, 'alter Inhalt\n');
  const history = require('../server/lib/history');
  const { id } = history.snapshot(root, { trigger: 'compile' });
  fs.rmSync(path.join(root, 'kap'), { recursive: true });
  const restore = (c, file) => c.call('POST', '/api/history/restore', { id, file });

  const diff = await admin.call('GET', `/api/history/diff?id=${id}&to=current&file=kap/tief/eins.tex`);
  assert.match(diff.body.parts[0].value, /alter Inhalt/);

  let r = await restore(admin, 'kap/tief/eins.tex');
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(fs.readFileSync(abs, 'utf8'), 'alter Inhalt\n');

  // Inzwischen vorhandene Datei: vorher gesichert.
  fs.writeFileSync(abs, 'neuer Stand\n');
  assert.strictEqual((await restore(admin, 'kap/tief/eins.tex')).status, 200);
  const saved = history.list(root).some((e) => history.readSnapshotFile(root, e.id, 'kap/tief/eins.tex') === 'neuer Stand\n');
  assert.ok(saved, 'bisheriger Stand steht im Verlauf');

  // Ordner bzw. Datei im Weg: nichts wird überschrieben.
  fs.rmSync(path.join(root, 'kap'), { recursive: true });
  fs.writeFileSync(path.join(root, 'kap'), 'im Weg');
  r = await restore(admin, 'kap/tief/eins.tex');
  assert.strictEqual(r.status, 409, r.text);
  assert.ok(!r.text.includes(path.basename(path.dirname(root)) + path.sep));
  assert.strictEqual(fs.readFileSync(path.join(root, 'kap'), 'utf8'), 'im Weg');
  fs.rmSync(path.join(root, 'kap'));

  // Pfadausbruch und Verknüpfungen
  for (const file of ['../weg.tex', 'kap/../../weg.tex', '.trash/x.tex']) assert.strictEqual((await restore(admin, file)).status, 400, file);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-out-'));
  test.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(root, 'kap'), 'junction');
  assert.strictEqual((await restore(admin, 'kap/tief/eins.tex')).status, 400);
  assert.deepStrictEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(path.join(root, 'kap'));

  assert.strictEqual((await admin.call('POST', '/api/share', { login: 'bob', role: 'reviewer' })).status, 200);
  const open = await user.call('POST', '/api/projects/open', { root });
  assert.strictEqual(open.status, 200, open.text);
  assert.strictEqual((await restore(user, 'kap/tief/eins.tex')).status, 403);
  assert.ok(!fs.existsSync(abs));
});
