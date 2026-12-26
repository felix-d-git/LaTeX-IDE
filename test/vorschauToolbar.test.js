// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #265: Toolbar-Einfügen bei offener Vorschau ändert kein Dokument.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { EditorState } = require('@codemirror/state');

const src = (f) => path.join(__dirname, '../client/src', f);

const fakeEl = () => ({
  children: [], handlers: {}, classList: { add() {}, remove() {}, toggle() {} },
  append(...c) { this.children.push(...c); },
  appendChild(c) { this.children.push(c); },
  addEventListener(t, fn) { this.handlers[t] = fn; },
  setAttribute(k, v) { this[k] = v; },
  querySelector(q) { return (this[q] ||= fakeEl()); },
});

test('Fett bei sichtbarer Vorschau schreibt nicht in den verdeckten Editor', async () => {
  const { outputFiles } = esbuild.buildSync({ entryPoints: [src('editorToolbar.js')], bundle: true, format: 'esm', write: false });
  globalThis.document = { cookie: '', documentElement: { style: {} }, body: fakeEl(), addEventListener() {}, createElement: fakeEl, getElementById: (id) => (els[id] ||= fakeEl()) };
  const els = {};
  globalThis.ResizeObserver = class { observe() {} };
  globalThis.window = { addEventListener() {} };
  const mod = await import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));

  let state = EditorState.create({ doc: 'text' });
  const view = { get state() { return state; }, dispatch: (...tr) => (state = state.update(...tr).state), focus() {} };
  let pane = 'preview';
  mod.setupEditorToolbar({ getView: () => mod.visibleView(pane, view), isVisual: () => false, onSetVisual() {} });
  const bold = els['editor-toolbar']['.ui-toolbar-left'].children.find((c) => c['aria-label']?.startsWith('Fett'));
  bold.handlers.click();
  assert.strictEqual(state.doc.toString(), 'text');
  pane = 'text';
  bold.handlers.click();
  assert.match(state.doc.toString(), /\\textbf\{/);
});

test('main.js gibt Toolbar und Menüs nur den sichtbaren Editor', () => {
  const main = fs.readFileSync(src('main.js'), 'utf8');
  assert.strictEqual(main.match(/getView: getVisibleView,/g)?.length, 2);
  assert.doesNotMatch(main, /getView: \(\) => editorMgr\.view/);
});
