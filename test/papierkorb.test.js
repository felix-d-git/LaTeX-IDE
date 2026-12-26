// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Projekt-Papierkorb (.trash): auflisten, wiederherstellen ohne Überschreiben, leeren nur innerhalb.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const t = require('../server/lib/treeOps');
const { startServer, adminAndUser, rootOf } = require('./_server');

function tmp(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-trash-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), c);
  }
  return root;
}
const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');

test('Gleiche Namen behalten den ursprünglichen Pfad und kommen dorthin zurück', () => {
  const root = tmp({ 'kap/a.tex': 'eins' });
  t.deletePath(root, 'kap/a.tex');
  fs.writeFileSync(path.join(root, 'kap', 'a.tex'), 'zwei');
  t.deletePath(root, 'kap');
  const items = t.listTrash(root);
  assert.deepStrictEqual(items.map((i) => i.path), ['kap/a.tex', 'kap/a.tex']);
  assert.ok(items.every((i) => i.deletedAt && i.size === 4));
  assert.strictEqual(t.restoreTrash(root, items[0].id), 'kap/a.tex');
  const first = read(root, 'kap/a.tex');
  assert.throws(() => t.restoreTrash(root, items[1].id), (e) => e.conflict && /wieder vorhanden/.test(e.message));
  assert.strictEqual(read(root, 'kap/a.tex'), first);
  assert.strictEqual(t.listTrash(root).length, 1);
});

test('Namen nur aus der Liste, Verknüpfungen weder gelistet noch verfolgt', () => {
  const outside = tmp({ 'fremd.tex': 'fremd', 'deleted-2000-01-01/alt.tex': 'alt' });
  const root = tmp({ 'a.tex': 'a', 'main.tex': 'm' });
  t.deletePath(root, 'a.tex');
  const [item] = t.listTrash(root);
  const bucket = path.join(root, '.trash', item.id.split('/')[0]);
  fs.symlinkSync(outside, path.join(bucket, 'link'), 'junction');
  assert.deepStrictEqual(t.listTrash(root).map((i) => i.path), ['a.tex']);
  for (const id of ['../main.tex', `${item.id.split('/')[0]}/link/fremd.tex`, path.join(outside, 'fremd.tex'), 'x', undefined]) {
    assert.throws(() => t.restoreTrash(root, id), /Nicht im Papierkorb/, String(id));
  }
  t.emptyTrash(root);
  assert.deepStrictEqual(fs.readdirSync(path.join(root, '.trash')), []);
  assert.strictEqual(read(outside, 'fremd.tex'), 'fremd');
  assert.strictEqual(read(root, 'main.tex'), 'm');

  // .trash selbst ist eine Verknüpfung: nichts listen, leeren, ablaufen lassen oder hineinverschieben.
  fs.rmdirSync(path.join(root, '.trash'));
  fs.symlinkSync(outside, path.join(root, '.trash'), 'junction');
  assert.deepStrictEqual(t.listTrash(root), []);
  t.emptyTrash(root);
  t.purgeTrash(root);
  assert.throws(() => t.deletePath(root, 'main.tex'));
  assert.deepStrictEqual(fs.readdirSync(outside).sort(), ['deleted-2000-01-01', 'fremd.tex']);
  assert.strictEqual(read(root, 'main.tex'), 'm');
});

test('Ablauf nach 30 Tagen auch für Zusatzordner gleichen Tages', () => {
  const root = tmp({ '.trash/deleted-2000-01-01_2/a.tex': 'alt' });
  t.purgeTrash(root);
  assert.deepStrictEqual(fs.readdirSync(path.join(root, '.trash')), []);
});

test('API: Rechte, Wiederherstellen, 409, Leeren; Zip-Export ohne .trash', async () => {
  const srv = await startServer();
  test.after(() => srv.stop());
  const { admin, user } = await adminAndUser(srv);
  const root = rootOf(srv, (await admin.call('POST', '/api/projects/create', { name: 'Korb' })).body);
  await admin.call('POST', '/api/projects/open', { root });
  fs.writeFileSync(path.join(root, 'geheimrest.tex'), 'x');
  assert.strictEqual((await admin.call('DELETE', '/api/tree?path=geheimrest.tex')).status, 200);

  const cookie = Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  for (const url of ['/api/download/zip', '/api/projects/Korb/download/zip', '/api/projects/download/zip?items=%5B%22Korb%22%5D']) {
    const res = await fetch(srv.base + url, { headers: { Cookie: cookie } });
    assert.strictEqual(res.status, 200, url);
    const zip = Buffer.from(await res.arrayBuffer());
    assert.ok(zip.includes('main.tex'), url);
    assert.ok(!zip.includes('.trash') && !zip.includes('geheimrest'), url);
  }

  assert.strictEqual((await admin.call('POST', '/api/share', { login: 'bob', role: 'reviewer' })).status, 200);
  await user.call('POST', '/api/projects/open', { root });
  const list = await user.call('GET', '/api/history/trash');
  assert.strictEqual(list.status, 200, list.text);
  const [item] = list.body.items;
  assert.strictEqual(item.path, 'geheimrest.tex');
  const restore = (c, id) => c.call('POST', '/api/history/trash/restore', { id });
  assert.strictEqual((await restore(user, item.id)).status, 403);
  assert.strictEqual((await user.call('DELETE', '/api/history/trash')).status, 403);

  fs.writeFileSync(path.join(root, 'geheimrest.tex'), 'neu');
  const conflict = await restore(admin, item.id);
  assert.strictEqual(conflict.status, 409, conflict.text);
  assert.strictEqual(read(root, 'geheimrest.tex'), 'neu');
  assert.strictEqual((await restore(admin, '../../main.tex')).status, 400);
  fs.rmSync(path.join(root, 'geheimrest.tex'));
  assert.strictEqual((await restore(admin, item.id)).status, 200);
  assert.strictEqual(read(root, 'geheimrest.tex'), 'x');

  await admin.call('DELETE', '/api/tree?path=geheimrest.tex');
  assert.strictEqual((await admin.call('DELETE', '/api/history/trash')).status, 200);
  assert.deepStrictEqual((await admin.call('GET', '/api/history/trash')).body.items, []);
});
