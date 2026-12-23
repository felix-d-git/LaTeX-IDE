// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Einfüge-Befehle und Code-Check-Filter des Editors.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const esbuild = require('esbuild');

async function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-test-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'bundle.mjs');
  await esbuild.build({
    stdin: {
      contents: `export * from './client/src/editorCommands.js'; export { EditorState } from '@codemirror/state';`,
      resolveDir: path.join(__dirname, '..'),
    },
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
  });
  return import(pathToFileURL(out).href);
}

function fakeView(EditorState, doc, anchor = 0) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor } }),
    dispatch(spec) { view.state = view.state.update(spec).state; },
    focus() {},
  };
  return view;
}

test('Code-Check-Rand: Filter nimmt eine Liste, LanguageTool fehlt, Rest bleibt (#260)', async () => {
  const { codeCheckMarkers } = await load();
  const list = [{ source: 'LaTeX', from: 0 }, { source: 'LanguageTool', from: 1 }, { from: 2 }];
  assert.deepStrictEqual(codeCheckMarkers(list), [list[0], list[2]]);
});

test('Überschrift wird ersetzt statt verschachtelt (#264)', async () => {
  const { insertAtLineStart, EditorState } = await load();
  const apply = (doc, ...cmds) => {
    const v = fakeView(EditorState, doc, doc.length);
    for (const c of cmds) insertAtLineStart(v, `\\${c}{}`);
    return v.state.doc.toString();
  };
  assert.strictEqual(apply('Text', 'section', 'subsection'), '\\subsection{Text}');
  assert.strictEqual(apply('Text', 'section', 'section'), '\\section{Text}');
  assert.strictEqual(apply('  \\section*[Kurz]{Lang} \\label{a}', 'paragraph'), '  \\paragraph*[Kurz]{Lang} \\label{a}');
  assert.strictEqual(apply('\\subsubsection{T}', 'section'), '\\section{T}');
  assert.strictEqual(apply('Text % \\section{alt}', 'section'), '\\section{Text % \\section{alt}}');
});

test('Formel vor nicht leerer Zeile klebt nicht am Folgetext (#264)', async () => {
  const { insertAtCursor, SNIPPETS, EditorState } = await load();
  const v = fakeView(EditorState, '\\begin{enumerate}');
  insertAtCursor(v, SNIPPETS.math);
  assert.strictEqual(v.state.doc.toString(), '$$\n\n$$\n\\begin{enumerate}');
  assert.strictEqual(v.state.selection.main.head, 3);
  for (const f of ['menuBar.js', 'editorToolbar.js']) {
    assert.ok(fs.readFileSync(path.join(__dirname, '..', 'client', 'src', f), 'utf8').includes('SNIPPETS.math'), f);
  }
});
