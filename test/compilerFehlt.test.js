// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { compile } = require('../server/lib/compile');

test('Fehlendes TeX-Programm ergibt genau eine verständliche Fehlerkarte ohne Serverpfade (#261)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-nocompiler-'));
  const keys = Object.keys(process.env).filter((k) => k.toLowerCase() === 'path');
  const saved = keys.map((k) => process.env[k]);
  t.after(() => {
    keys.forEach((k, i) => { process.env[k] = saved[i]; });
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}x\\end{document}\n');
  keys.forEach((k) => { process.env[k] = root; });
  const r = await compile(root, 'main.tex', {});
  assert.strictEqual(r.success, false);
  assert.strictEqual(r.errors.length, 1);
  assert.match(r.errors[0].message, /nicht gestartet.*(TeX Live\/MiKTeX|Tectonic)/);
  assert.ok(!JSON.stringify(r.errors).includes(path.basename(root)));
});
