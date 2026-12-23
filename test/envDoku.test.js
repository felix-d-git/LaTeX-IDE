// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #281: jede im Server gelesene Umgebungsvariable ist dokumentiert oder hier als intern markiert.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
// Von Startern, Installern, der Desktop-App oder Tests gesetzt, nicht zum Einstellen in .env gedacht.
const INTERNAL = new Set(['INSTALL_KIND', 'LIDE_ELECTRON', 'LOCAL_NO_BROWSER', 'TEXINPUTS', 'TEXMFCACHE', 'LATEX_IDE_DATA', 'LATEX_IDE_LOCAL', 'REMOTE_URL']);

const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
const files = (dir) => fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })
  .flatMap((d) => (d.isDirectory() ? files(`${dir}/${d.name}`) : [`${dir}/${d.name}`]));

test('Umgebungsvariablen des Servers sind dokumentiert', () => {
  const used = new Set();
  for (const f of files('server').filter((x) => x.endsWith('.js'))) {
    const src = read(f);
    for (const m of src.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)) used.add(m[1]); // process.env.X und env.X
    for (const m of src.matchAll(/\{([A-Z0-9_,\s]+)\}\s*=\s*process\.env\b/g)) m[1].split(',').forEach((n) => n.trim() && used.add(n.trim()));
  }
  for (const m of read('server/lib/limits.js').matchAll(/\['([A-Z][A-Z0-9_]+)',/g)) used.add(m[1]); // per Tabelle gelesen
  const docs = ['.env.example', 'README.md', ...files('docs').filter((x) => x.endsWith('.md'))].map(read).join('\n');
  const missing = [...used].filter((n) => !INTERNAL.has(n) && !new RegExp(`\\b${n}\\b`).test(docs));
  assert.deepStrictEqual(missing, []);
});
