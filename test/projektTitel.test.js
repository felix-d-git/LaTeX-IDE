// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #254: the project name lands escaped in \title{…}; with TeX installed it really compiles.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const projects = require('../server/lib/projects');

const hasTex = spawnSync('pdflatex', ['--version'], { windowsHide: true }).status === 0;
const NAMES = {
  Test_1: 'Test\\_1',
  'A & B': 'A \\& B',
  '100%': '100\\%',
  'C#': 'C\\#',
  '{x': '\\{x',
  'a$b^c~d}': 'a\\$b\\textasciicircum{}c\\textasciitilde{}d\\}',
};

test('Sonderzeichen im Projektnamen werden in \\title maskiert', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-titel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, tex] of Object.entries(NAMES)) {
    const root = projects.createProject(dir, name);
    const main = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    assert.ok(main.includes(`\\title{${tex}}`), name);
  }
});

test('alle Namen kompilieren', { skip: !hasTex && 'kein pdflatex', timeout: 120000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-titel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Ein Lauf für alle Titel.
  const titles = Object.keys(NAMES).map((n) => {
    const main = fs.readFileSync(path.join(projects.createProject(dir, n), 'main.tex'), 'utf8');
    return main.match(/^\\title\{.*\}$/m)[0] + '\n\\maketitle';
  });
  const main = fs.readFileSync(path.join(dir, 'Test_1', 'main.tex'), 'utf8');
  const all = main.replace(/\\title\{[\s\S]*(?=\\section)/, () => `\\author{}\n\\begin{document}\n${titles.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'alle.tex'), all);
  const run = spawnSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', 'alle.tex'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(run.status, 0, run.stdout.slice(-1500));
});
