// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #252: cyclic \input must not blow up (synchronous on the main thread).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { countWords, expandInputs } = require('../server/lib/wordcount');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-zyklus-'));
  test.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(root, f), c);
  return root;
}

// 6 Selbstaufrufe reichen ohne Korrektur für 6^4 Wörter; mit 20 wie im Issue liefe der Test minutenlang.
test('Selbstaufrufe und wechselseitige Einbindung enden sofort', () => {
  const self = project({ 'main.tex': 'wort\n' + '\\input{main}\n'.repeat(6) });
  assert.strictEqual(countWords(self, 'main.tex').words, 1);
  const many = project({ 'main.tex': 'wort\n' + '\\input{main}\n'.repeat(20) });
  assert.strictEqual(countWords(many, 'main.tex').words, 1);
  const mutual = project({ 'main.tex': '\\input{a}\n'.repeat(20), 'a.tex': 'alpha\n' + '\\input{b}\n'.repeat(20), 'b.tex': 'beta\n' + '\\input{a}\n'.repeat(20) });
  assert.strictEqual(countWords(mutual, 'main.tex').words, 20 * (1 + 20)); // a.tex je einmal alpha + 20 mal beta, zurück nach a wird übersprungen
});

test('dieselbe Datei mehrfach bleibt erhalten; Obergrenzen greifen', () => {
  const root = project({ 'main.tex': '\\input{a}\n\\input{a}\n', 'a.tex': 'hallo welt' });
  assert.strictEqual(countWords(root, 'main.tex').words, 4);
  assert.strictEqual(expandInputs(root, '\\input{a}'.repeat(2000), 'main.tex').length, 500 * 'hallo welt'.length);
  fs.writeFileSync(path.join(root, 'gross.tex'), 'x'.repeat(1_000_000));
  assert.ok(expandInputs(root, '\\input{gross}'.repeat(50), 'main.tex').length <= 5_000_000);
});
