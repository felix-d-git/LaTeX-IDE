// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #275: jede Offline-Sicherung bekommt eine eigene Datei; 4415 sichert mit; sonst Text zum Kopieren.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const treeOps = require('../server/lib/treeOps');
const { loadCollab } = require('./_collabClient');

const settle = () => new Promise((r) => setTimeout(r, 100));

// Verbindung ohne Server-Stand, lokal getippt, Server schließt mit `code`
async function conflict(c, text, code) {
  const s = await c.open('a.tex');
  s.provider.synced = false;
  s.ytext.insert(0, text);
  s.provider.close(code, '');
  c.mod.closeSession('a.tex');
  await settle();
}

test('zwei Konflikte ergeben zwei Dateien (auch 4415), die Meldung nennt den Namen', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-konflikt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c = await loadCollab((b) => ({ ok: true, path: treeOps.uploadFile(root, b.dir, b.name, b.content, b.overwrite) }));
  await conflict(c, 'ERSTE', 4409);
  await conflict(c, 'ZWEITE', 4415);
  const files = fs.readdirSync(root).sort();
  assert.strictEqual(files.length, 2, files.join());
  assert.deepStrictEqual(files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).sort(), ['ERSTE', 'ZWEITE']);
  for (const f of files) assert.ok(c.alerts.some((a) => a.includes(`"${f}"`)), `${f} fehlt in ${c.alerts.join(' | ')}`);
});

test('scheitert das Hochladen, bleibt der Text kopierbar', async () => {
  const c = await loadCollab(() => {
    throw new Error('Speicher voll');
  });
  await conflict(c, 'RETTE MICH', 4404);
  assert.deepStrictEqual(c.offered.map((o) => o.text), ['RETTE MICH']);
  assert.match(c.offered[0].message, /Speicher voll/);
});
