// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// LanguageTool-Anzeige (#209): Satzgrenzen und Fehlerzähler.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = require('esbuild').buildSync({ entryPoints: [path.join(__dirname, '../client/src/ltLogic.js')], bundle: true, format: 'esm', write: false }).outputFiles[0].text;
const load = () => import('data:text/javascript,' + encodeURIComponent(src));

test('sentenceRange: Satz bis Satzzeichen, ohne Leerraum', async () => {
  const { sentenceRange } = await load();
  const t = 'Erster Satz. Zweiter Satz hier! Dritter?';
  const at = (needle) => sentenceRange(t, t.indexOf(needle));
  assert.deepStrictEqual(at('Erster'), [0, 12]);
  assert.deepStrictEqual(at('hier'), [13, 31]);
  assert.deepStrictEqual(at('Dritter'), [32, 40]);
});

test('sentenceRange: Dezimalzahl trennt nicht, Leerzeile und Befehle schon', async () => {
  const { sentenceRange } = await load();
  assert.deepStrictEqual(sentenceRange('Wert 3.5 ist gut.', 6), [0, 17]);
  const p = 'Absatz eins ohne Punkt\n\nAbsatz zwei.';
  assert.deepStrictEqual(sentenceRange(p, 3), [0, 22]);
  assert.deepStrictEqual(sentenceRange(p, 30), [24, 36]);
  const e = 'Vor dem Text\n\\begin{itemize}\n\\item Eins\n\\end{itemize}';
  assert.deepStrictEqual(sentenceRange(e, 2), [0, 12]);
  assert.strictEqual(e.slice(...sentenceRange(e, e.indexOf('Eins'))), 'Eins');
});

test('sentenceRange: Position in Leerraum zwischen Trennern → null', async () => {
  const { sentenceRange } = await load();
  assert.strictEqual(sentenceRange('A.\n\n\n', 4), null);
});

test('trackResult: Meldung erst nach 2 Fehlschlägen in Folge, Erfolg setzt zurück', async () => {
  const { trackResult } = await load();
  let s = trackResult(0, false);
  assert.deepStrictEqual(s, { fails: 1, show: false, justShown: false });
  s = trackResult(s.fails, false);
  assert.deepStrictEqual(s, { fails: 2, show: true, justShown: true });
  s = trackResult(s.fails, false);
  assert.deepStrictEqual(s, { fails: 3, show: true, justShown: false });
  s = trackResult(s.fails, true);
  assert.deepStrictEqual(s, { fails: 0, show: false, justShown: false });
  s = trackResult(0, false);
  assert.strictEqual(s.show, false); // Erfolg dazwischen → wieder bei 1
});

test('Timeout 60 s an allen Stellen', async () => {
  const { LT_TIMEOUT_MS } = await load();
  assert.strictEqual(LT_TIMEOUT_MS, 60000);
  for (const f of ['../server/index.js', '../server/desktop.js']) {
    const code = fs.readFileSync(path.join(__dirname, f), 'utf8');
    const i = code.indexOf("'/v2/check'");
    assert.match(code.slice(i, i + 400), /AbortSignal\.timeout\(60000\)/);
  }
});

test('buildDiagnostics: Grammatik = gelber Satz (#214), Wörterbuchwort wird nicht markiert (#213)', async () => {
  const { buildDiagnostics } = await load();
  const text = 'Ich gehen nach Hause. Das ist ein Tset.';
  const matches = [
    { offset: 4, length: 5, message: 'Grammatik', rule: { issueType: 'grammar' }, replacements: [{ value: 'gehe' }] },
    { offset: 34, length: 4, message: 'Tippfehler', rule: { issueType: 'misspelling' }, replacements: [{ value: 'Test' }] },
  ];
  const added = [];
  const d = buildDiagnostics(text, matches, [], (w) => added.push(w));
  assert.strictEqual(d.length, 2);
  assert.deepStrictEqual([d[0].from, d[0].to, d[0].markClass, d[0].severity], [0, 21, 'cm-lt-sentence', 'warning']);
  assert.deepStrictEqual(d[0].actions.map((a) => a.name), ['gehen → gehe']);
  assert.deepStrictEqual([d[1].markClass, d[1].actions.map((a) => a.name)], ['cm-lt-spell', ['Test', 'Zum Wörterbuch']]);
  d[1].actions[1].apply();
  assert.deepStrictEqual(added, ['Tset']);
  const filtered = buildDiagnostics(text, matches, ['Tset']);
  assert.deepStrictEqual(filtered.map((x) => x.markClass), ['cm-lt-sentence']);
  const css = fs.readFileSync(path.join(__dirname, '../client/style.css'), 'utf8');
  assert.match(css, /\.cm-editor \.cm-lintRange\.cm-lt-sentence \{[^}]*border-bottom: 3px solid #e5b800/);
});

test('ltMenuItems: Rechtsklick zeigt Vorschläge, Rechtschreibung zuerst, ersetzt an gemappter Position (#213)', async () => {
  const { buildDiagnostics, ltMenuItems } = await load();
  const text = 'Ich gehen nach Hause. Das ist ein Tset.';
  const matches = [
    { offset: 4, length: 5, message: 'G', rule: { issueType: 'grammar' }, replacements: [{ value: 'gehe' }] },
    { offset: 34, length: 4, message: 'T', rule: { issueType: 'misspelling' }, replacements: [{ value: 'Test' }] },
  ];
  const [sentence, spell] = buildDiagnostics(text, matches, [], () => {});
  const changes = [];
  const view = { dispatch: (tr) => changes.push(tr.changes) };
  const items = ltMenuItems([{ d: sentence, from: 10, to: 31 }, { d: spell, from: 44, to: 48 }, { d: { source: 'LaTeX' }, from: 0, to: 1 }], view);
  assert.deepStrictEqual(items.map((i) => i.label || i.type), ['Test', 'Zum Wörterbuch', 'divider', 'gehen → gehe']);
  items[0].onClick(); // Text um 10 Zeichen verschoben → Ersatz an 44, nicht 34
  items[3].onClick();
  assert.deepStrictEqual(changes, [{ from: 44, to: 48, insert: 'Test' }, { from: 14, to: 19, insert: 'gehe' }]);
  assert.deepStrictEqual(ltMenuItems([], view), []);
});
