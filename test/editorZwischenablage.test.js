// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #290: Cut/Copy/Paste nehmen die Auswahl zum Zeitpunkt des Schreibens, nicht die vom Öffnen des Menüs.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const esbuild = require('esbuild');
const { EditorState } = require('@codemirror/state');

// Dialoge als Attrappe: die Meldungen landen in globalThis.__messages.
const dialogs = { name: 'dialogs', setup(b) {
  b.onResolve({ filter: /dialogs\.js$/ }, () => ({ path: 'd', namespace: 'fake' }));
  b.onLoad({ filter: /./, namespace: 'fake' }, () => ({ contents: 'export const showMessage = async ({ text }) => globalThis.__messages.push(text);' }));
} };
const load = async () => {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(__dirname, '../client/src/clipboard.js')], bundle: true, format: 'esm', write: false, plugins: [dialogs] });
  return import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
};

function fakeView(doc, from, to) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor: from, head: to } }),
    dispatch(tr) {
      view.state = view.state.update(tr).state;
    },
    focus() {},
  };
  return view;
}
const clipboard = (api) => Object.defineProperty(globalThis, 'navigator', { value: { clipboard: api }, configurable: true });
// Änderung eines Mitarbeiters: die eigene Auswahl wandert mit
const remoteInsert = (view) => view.dispatch({ changes: { from: 0, insert: 'NEU ' } });

test('Änderung zwischen Menü öffnen und Ausführen: Paste und Cut treffen die aktuelle Stelle', async () => {
  const { editorClipboard } = await load();
  let written = '';
  clipboard({ readText: async () => 'X', writeText: async (t) => (written = t) });

  let view = fakeView('eins zwei drei', 5, 9);
  let clip = editorClipboard(view, () => 'a.tex'); // Menü offen
  remoteInsert(view);
  await clip.paste();
  assert.strictEqual(view.state.doc.toString(), 'NEU eins X drei');

  view = fakeView('eins zwei drei', 5, 9);
  clip = editorClipboard(view, () => 'a.tex');
  remoteInsert(view);
  await clip.cut();
  assert.strictEqual(written, 'zwei');
  assert.strictEqual(view.state.doc.toString(), 'NEU eins  drei');
});

test('Änderung während des Wartens auf die Zwischenablage', async () => {
  const { editorClipboard } = await load();
  const view = fakeView('eins zwei drei', 5, 9);
  clipboard({
    readText: async () => (remoteInsert(view), 'X'),
    writeText: async () => view.dispatch({ changes: { from: 6, to: 7, insert: 'W' } }), // ändert das Markierte
  });
  const clip = editorClipboard(view, () => 'a.tex');
  await clip.paste();
  assert.strictEqual(view.state.doc.toString(), 'NEU eins X drei');

  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'eins zwei drei' }, selection: { anchor: 5, head: 9 } });
  await clip.cut();
  assert.strictEqual(view.state.doc.toString(), 'eins zWei drei', 'nicht Kopiertes wird nicht gelöscht');
});

test('#267: ohne Zwischenablage wird nichts gelöscht, sondern auf die Tastatur verwiesen', async () => {
  const { editorClipboard } = await load();
  clipboard(undefined); // http://<server>: navigator.clipboard fehlt
  const alerts = (globalThis.__messages = []);
  globalThis.document = { createElement: () => ({ style: {}, select() {}, remove() {} }), body: { appendChild() {} }, execCommand: () => false };
  const view = fakeView('eins zwei drei', 5, 9);
  const clip = editorClipboard(view, () => 'a.tex');
  await clip.cut();
  await clip.copy();
  await clip.paste();
  assert.strictEqual(view.state.doc.toString(), 'eins zwei drei');
  assert.deepStrictEqual(alerts.map((a) => a.match(/Strg\+./)[0]), ['Strg+X', 'Strg+C', 'Strg+V']);
});
