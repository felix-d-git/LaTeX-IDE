// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #285: Trefferobergrenze der Suche, Zwischenspeicher für /api/refs, asynchrones Kopieren.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { searchProject, collectRefs } = require('../server/lib/search');
const projects = require('../server/lib/projects');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lide-gross-'));

test('Suche endet bei 1000 Treffern und meldet weitere', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.tex'), 'x\n'.repeat(999) + 'x\n');
  const genau = await searchProject(root, 'x');
  assert.deepStrictEqual([genau.length, genau.more], [1000, false]);
  fs.writeFileSync(path.join(root, 'b.tex'), 'xx\n');
  const mehr = await searchProject(root, 'x');
  assert.deepStrictEqual([mehr.reduce((n, r) => n + r.matches.length, 0), mehr.more], [1000, true]);
});

test('collectRefs liest unveränderte Dateien nicht erneut, erkennt Änderungen und Löschungen', async () => {
  const root = tmp();
  const a = path.join(root, 'a.tex');
  fs.writeFileSync(a, '\\label{eins}');
  fs.writeFileSync(path.join(root, 'b.bib'), '@book{knuth, title={TeX}, author={Knuth}}');
  const reads = test.mock.method(fs.promises, 'readFile');
  const first = await collectRefs(root);
  assert.deepStrictEqual(first.labels, ['eins']);
  assert.strictEqual(first.bibKeys[0].title, 'TeX');
  assert.strictEqual(reads.mock.callCount(), 2);
  assert.deepStrictEqual(await collectRefs(root), first);
  assert.strictEqual(reads.mock.callCount(), 2);
  fs.writeFileSync(a, '\\label{zweitens}');
  assert.deepStrictEqual((await collectRefs(root)).labels, ['zweitens']);
  assert.strictEqual(reads.mock.callCount(), 3);
  fs.rmSync(a);
  assert.deepStrictEqual((await collectRefs(root)).labels, []);
  reads.mock.restore();
});

test('abgebrochene Kopie hinterlässt nichts', async () => {
  const dir = tmp();
  projects.createProject(dir, 'A');
  const cp = test.mock.method(fs.promises, 'cp', async (src, dest) => {
    fs.writeFileSync(path.join(dest, 'halb.tex'), 'halb');
    throw new Error('kaputt');
  });
  await assert.rejects(projects.copyProject(dir, 'A', 'B'), /kaputt/);
  cp.mock.restore();
  assert.deepStrictEqual(fs.readdirSync(dir), ['A']);
});

test('gleichzeitige Kopien vermischen sich nicht und löschen nichts Fremdes', async () => {
  const dir = tmp();
  projects.createProject(dir, 'A');
  projects.createProject(dir, 'C');
  fs.writeFileSync(path.join(dir, 'C', 'nur-c.tex'), 'c');
  const same = await Promise.allSettled([projects.copyProject(dir, 'A', 'B'), projects.copyProject(dir, 'C', 'B')]);
  assert.deepStrictEqual(same.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const won = same.findIndex((r) => r.status === 'fulfilled');
  assert.strictEqual(fs.existsSync(path.join(dir, 'B', 'nur-c.tex')), won === 1);
  const auto = await Promise.all([projects.copyProject(dir, 'A'), projects.copyProject(dir, 'A')]);
  assert.notStrictEqual(auto[0], auto[1]);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['A', 'A (Copy 2)', 'A (Copy)', 'B', 'C']);
});
