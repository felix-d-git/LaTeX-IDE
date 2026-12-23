// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #251: overwrite on move and delete in the tree go to .trash instead of being wiped.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const t = require('../server/lib/treeOps');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-move-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), c);
  }
  return root;
}
const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');
const bucket = `.trash/deleted-${new Date().toISOString().slice(0, 10)}`;

test('Überschreiben sichert das Ziel in den Papierkorb', () => {
  const root = project({ 'kap/neu.tex': 'neu', 'kap2/kap/alt.tex': 'alt' });
  assert.throws(() => t.movePath(root, 'kap', 'kap2'), (e) => e.conflict && e.isDir === true);
  assert.strictEqual(t.movePath(root, 'kap', 'kap2', true), 'kap2/kap');
  assert.strictEqual(read(root, 'kap2/kap/neu.tex'), 'neu');
  assert.strictEqual(read(root, `${bucket}/kap2/kap/alt.tex`), 'alt');
});

test('Scheitert das Sichern oder das Verschieben, bleibt alles unverändert', (ctx) => {
  const root = project({ 'a.tex': 'quelle', 'sub/a.tex': 'ziel' });
  const real = fs.renameSync;
  let fail = (from) => from === path.join(root, 'sub', 'a.tex'); // Sichern
  ctx.mock.method(fs, 'renameSync', (from, to) => {
    if (fail(from)) throw Object.assign(new Error(`EPERM ${from}`), { code: 'EPERM' });
    return real(from, to);
  });
  const unchanged = () => [read(root, 'a.tex'), read(root, 'sub/a.tex')];
  assert.throws(() => t.movePath(root, 'a.tex', 'sub', true), (e) => /Papierkorb/.test(e.message) && !e.message.includes(root));
  assert.deepStrictEqual(unchanged(), ['quelle', 'ziel']);
  fail = (from) => from === path.join(root, 'a.tex'); // Verschieben
  assert.throws(() => t.movePath(root, 'a.tex', 'sub', true), /nichts geändert/);
  assert.deepStrictEqual(unchanged(), ['quelle', 'ziel']);
});

test('Quelle = Ziel, in sich selbst und Ziel enthält Quelle: nichts wird gelöscht', () => {
  const root = project({ 'x/x/a.tex': 'a', 'b.tex': 'b' });
  assert.strictEqual(t.movePath(root, 'b.tex', '', true), 'b.tex');
  assert.throws(() => t.movePath(root, 'x', 'x/x', true), /sich selbst/);
  assert.throws(() => t.movePath(root, 'x/x', '', true), /enthält die Quelle/);
  assert.strictEqual(read(root, 'x/x/a.tex'), 'a');
  assert.strictEqual(read(root, 'b.tex'), 'b');
  assert.ok(!fs.existsSync(path.join(root, '.trash')));
});

test('Löschen landet im Papierkorb, auch bei belegtem Namen darin', () => {
  const root = project({ 'a': 'datei' });
  t.deletePath(root, 'a');
  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'a', 'b.tex'), 'b');
  t.deletePath(root, 'a/b.tex');
  assert.ok(!fs.existsSync(path.join(root, 'a', 'b.tex')));
  assert.strictEqual(read(root, `${bucket}/a`), 'datei');
  assert.strictEqual(read(root, `${bucket}/doppelt/b.tex`), 'b');
});
