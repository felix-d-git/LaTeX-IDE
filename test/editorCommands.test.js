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
      contents: `export * from './client/src/editorCommands.js'; export { EditorState } from '@codemirror/state';
        export { Vim, CodeMirror } from '@replit/codemirror-vim'; export { EmacsHandler } from '@replit/codemirror-emacs';`,
      resolveDir: path.join(__dirname, '..'),
    },
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
    plugins: require('../build').options.plugins, // wie das ausgelieferte Bundle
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

test('Vim: u, Strg+R, :undo und :redo erreichen den UndoManager (#291)', async () => {
  const { bindModalUndo, Vim, CodeMirror, EditorState } = await load();
  const calls = [];
  const view = fakeView(EditorState, 'abc');
  bindModalUndo((v) => calls.push(['undo', v]), (v) => calls.push(['redo', v]));
  const cm = new CodeMirror(view);
  Vim.handleKey(cm, 'u');
  Vim.handleKey(cm, '<C-r>');
  Vim.handleEx(cm, 'undo');
  Vim.handleEx(cm, 'redo');
  assert.deepStrictEqual(calls.map((c) => c[0]), ['undo', 'redo', 'undo', 'redo']);
  assert.ok(calls.every((c) => c[1] === view));
});

test('Emacs: C-/, C-_, C-z, C-x u und Redo erreichen den UndoManager (#291)', async () => {
  const { bindModalUndo, EmacsHandler, EditorState } = await load();
  const calls = [];
  const view = fakeView(EditorState, 'abc');
  bindModalUndo(() => calls.push('undo'), () => calls.push('redo'));
  const handler = new EmacsHandler(view);
  const press = (key, code, mods = {}) => handler.handleKeyboard({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
  press('/', 'Slash', { ctrlKey: true });
  press('_', 'Minus', { ctrlKey: true, shiftKey: true });
  press('z', 'KeyZ', { ctrlKey: true });
  press('x', 'KeyX', { ctrlKey: true });
  press('u', 'KeyU');
  press('z', 'KeyZ', { ctrlKey: true, shiftKey: true });
  assert.deepStrictEqual(calls, ['undo', 'undo', 'undo', 'undo', 'redo']);
});

test('Emacs: M-y ersetzt nur das Eingefügte, Änderungen anderer bleiben', async () => {
  const { EmacsHandler, EditorState } = await load();
  const view = fakeView(EditorState, 'eins zwei ');
  const handler = new EmacsHandler(view);
  const press = (k, mods) => handler.handleKeyboard({ key: k, code: `Key${k.toUpperCase()}`, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
  const select = (from, to) => view.dispatch({ selection: { anchor: from, head: to } });
  select(0, 4); press('w', { ctrlKey: true }); // Kill-Ring: eins
  select(1, 5); press('w', { ctrlKey: true }); // Kill-Ring: eins, zwei
  select(view.state.doc.length, view.state.doc.length);
  press('y', { ctrlKey: true });
  assert.strictEqual(view.state.doc.toString(), '  zwei');
  view.dispatch({ changes: { from: 0, insert: 'fremd' } });
  press('y', { altKey: true });
  assert.strictEqual(view.state.doc.toString(), 'fremd  eins');
});

test('Link: Sonderzeichen im Anzeigetext maskiert, eigenes LaTeX bleibt', async () => {
  const { linkText } = await load();
  assert.strictEqual(linkText('Bei_spiel & Co 50% #1 $'), 'Bei\\_spiel \\& Co 50\\% \\#1 \\$');
  assert.strictEqual(linkText('a~b^c'), 'a\\textasciitilde{}b\\textasciicircum{}c');
  assert.strictEqual(linkText('\\textbf{A_1}'), '\\textbf{A_1}');
});
