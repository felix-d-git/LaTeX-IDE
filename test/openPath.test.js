// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// "Öffnen mit" (#212): Pfad -> Projekt der lokalen Kopie, Traversal-sicher.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { resolveOpenPath } = require('../server/lib/openPath');

const root = path.join(os.tmpdir(), 'lide-openpath');
const projects = [{ projectId: 'p1', dir: path.join(root, 'Thesis') }, { projectId: 'p2', dir: path.join(root, 'Paper') }];

test('Datei im Projekt -> projectId + relativer Pfad', () => {
  assert.deepStrictEqual(resolveOpenPath(path.join(root, 'Paper', 'sec', 'a.tex'), projects), { projectId: 'p2', rel: 'sec/a.tex' });
});

test('Traversal, fremder Ordner, Präfix-Nachbar, Projektordner selbst, relativ -> null', () => {
  assert.strictEqual(resolveOpenPath(path.join(root, 'Thesis', '..', 'Other', 'a.tex'), projects), null);
  assert.strictEqual(resolveOpenPath(path.join(root, 'Thesis', 'x', '..', '..', 'Paper2', 'a.tex'), projects), null);
  assert.strictEqual(resolveOpenPath(path.join(root, 'Thesis2', 'a.tex'), projects), null);
  assert.strictEqual(resolveOpenPath(path.join(root, 'Thesis'), projects), null);
  assert.strictEqual(resolveOpenPath(path.join(os.tmpdir(), 'x.tex'), projects), null);
  assert.strictEqual(resolveOpenPath('Thesis/a.tex', projects), null);
});

test('.. innerhalb des Projekts wird aufgelöst', () => {
  assert.deepStrictEqual(resolveOpenPath(path.join(root, 'Thesis', 'a', '..', 'b.tex'), projects), { projectId: 'p1', rel: 'b.tex' });
});
