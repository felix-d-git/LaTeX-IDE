// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Duplizieren / Kopieren im Dateibaum (#294).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const t = require('../server/lib/treeOps');
const { startServer, adminAndUser, rootOf } = require('./_server');

function tmp(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-copy-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), c);
  }
  return root;
}
const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');
const has = (root, f) => fs.existsSync(path.join(root, f));

test('Namenskollision: nichts überschreiben, freier Name; Ordner samt Inhalt ohne interne Ordner', () => {
  const root = tmp({ 'a.tex': 'eins', 'kap/a.tex': 'zwei', 'kap/tief/b.tex': 'b', 'kap/.git/config': 'x', 'kap/a.aux': 'x', 'kap/.latex-ide-out/x.pdf': 'x', 'kap/.latex-ide.json': '{}' });
  assert.strictEqual(t.copyPath(root, 'a.tex', ''), 'a_2.tex');
  assert.strictEqual(t.copyPath(root, 'a.tex', 'kap'), 'kap/a_2.tex');
  assert.strictEqual(read(root, 'kap/a.tex'), 'zwei');
  assert.strictEqual(read(root, 'kap/a_2.tex'), 'eins');
  assert.strictEqual(t.copyPath(root, 'kap', ''), 'kap_2');
  assert.strictEqual(read(root, 'kap_2/tief/b.tex'), 'b');
  for (const f of ['kap_2/.git', 'kap_2/a.aux', 'kap_2/.latex-ide-out', 'kap_2/.latex-ide.json']) assert.ok(!has(root, f), f);
});

test('Nicht in sich selbst, nicht aus dem Projekt heraus, nicht in interne Ordner', () => {
  const root = tmp({ 'kap/tief/b.tex': 'b', '.trash/x.tex': 'x' });
  for (const target of ['kap', 'kap/tief']) assert.throws(() => t.copyPath(root, 'kap', target), /in sich selbst/, target);
  if (process.platform === 'win32') assert.throws(() => t.copyPath(root, 'kap', 'KAP/tief'), /in sich selbst/);
  for (const [from, to] of [['', ''], ['..', ''], ['kap', '..'], ['.trash/x.tex', ''], ['kap', '.trash'], ['kap', 'fehlt'], ['fehlt', '']]) {
    assert.throws(() => t.copyPath(root, from, to), undefined, `${from} -> ${to}`);
  }
  assert.deepStrictEqual(fs.readdirSync(root).sort(), ['.trash', 'kap']);
});

test('Verknüpfungen werden weder kopiert noch verfolgt', () => {
  const outside = tmp({ 'fremd.tex': 'fremd' });
  const root = tmp({ 'kap/a.tex': 'a' });
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
  fs.symlinkSync(outside, path.join(root, 'kap', 'link'), 'junction');
  assert.throws(() => t.copyPath(root, 'link', 'kap'));
  assert.throws(() => t.copyPath(root, 'link/fremd.tex', ''));
  assert.throws(() => t.copyPath(root, 'kap/a.tex', 'link'));
  assert.strictEqual(t.copyPath(root, 'kap', ''), 'kap_2');
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'kap_2')), ['a.tex']);
  assert.deepStrictEqual(fs.readdirSync(outside), ['fremd.tex']);
});

test('Kontingent: Größe des Quellbaums wird geprüft, bevor etwas entsteht', () => {
  const root = tmp({ 'kap/a.tex': '123', 'kap/tief/b.tex': '4567' });
  let asked;
  assert.throws(() => t.copyPath(root, 'kap', '', (n) => { asked = n; throw new Error('voll'); }), /voll/);
  assert.strictEqual(asked, 7);
  assert.deepStrictEqual(fs.readdirSync(root), ['kap']);
});

test('API: nur Schreibrecht, Kontingent 413, keine Serverpfade', async () => {
  const srv = await startServer({ USER_QUOTA_MB: '1' });
  test.after(() => srv.stop());
  const { admin, user } = await adminAndUser(srv);
  const root = rootOf(srv, (await admin.call('POST', '/api/projects/create', { name: 'Kopie' })).body);
  await admin.call('POST', '/api/projects/open', { root });
  fs.writeFileSync(path.join(root, 'klein.tex'), 'k');
  const share = async (role) => {
    assert.strictEqual((await admin.call('POST', '/api/share', { login: 'bob', role })).status, 200);
    await user.call('POST', '/api/projects/open', { root });
  };
  const asBob = () => user.call('POST', '/api/tree/copy', { path: 'klein.tex', targetDir: '' });

  await share('reviewer');
  assert.strictEqual((await asBob()).status, 403);
  assert.ok(!has(root, 'klein_2.tex'));
  await share('editor');
  assert.deepStrictEqual((await asBob()).body, { ok: true, path: 'klein_2.tex' });

  // Kontingent gilt für Nicht-Admins: eigenes Projekt von bob.
  const own = rootOf(srv, (await user.call('POST', '/api/projects/create', { name: 'Voll' })).body);
  await user.call('POST', '/api/projects/open', { root: own });
  fs.writeFileSync(path.join(own, 'gross.tex'), 'x'.repeat(600 * 1024));
  const full = await user.call('POST', '/api/tree/copy', { path: 'gross.tex', targetDir: '' });
  assert.strictEqual(full.status, 413, full.text);
  assert.ok(!has(own, 'gross_2.tex'));
  const missing = await admin.call('POST', '/api/tree/copy', { path: 'fehlt.tex', targetDir: '' });
  assert.strictEqual(missing.status, 400);
  assert.ok(!missing.text.includes(path.basename(srv.dataDir) + path.sep));
});
