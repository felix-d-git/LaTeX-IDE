// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Textsuche im PDF und Seitenfeld (#294).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

async function load(file) {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(__dirname, '../client/src', file)], bundle: true, format: 'esm', write: false, logLevel: 'silent' });
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('Seitenfeld: nur ganze Zahlen im Bereich', async () => {
  const { parsePage } = await load('pdfZoom.js');
  assert.strictEqual(parsePage(' 3 ', 17), 3);
  for (const bad of ['', '0', '18', 'x', '3x', '2.5', '-1']) assert.strictEqual(parsePage(bad, 17), null, bad);
});

test('Treffer über Elementgrenzen, ohne Regex-Wirkung der Eingabe', async () => {
  const { buildPageText, findMatches, matchParts } = await load('pdfSearch.js');
  const items = [{ str: 'Der schnelle', hasEOL: true }, { str: 'Fuchs (a+b)' }];
  const { text, starts } = buildPageText(items);
  const [m] = findMatches(text, 'SCHNELLE  fuchs');
  assert.deepStrictEqual(matchParts(items, starts, m), [{ i: 0, a: 4, b: 12 }, { i: 1, a: 0, b: 5 }]);
  assert.strictEqual(findMatches(text, '(a+b)').length, 1);
  assert.strictEqual(findMatches(text, '.').length, 0);
  assert.strictEqual(findMatches(text, '  ').length, 0);
});

test('Zähler, vor/zurück, Esc; nach neuem Kompilat keine alten Treffer', async () => {
  const els = {};
  const element = () => {
    const classes = new Set();
    const listeners = {};
    return {
      listeners, style: {}, value: '', textContent: '',
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      addEventListener(type, fn) { listeners[type] = fn; },
      focus() {}, select() {}, appendChild() {}, remove() {}, scrollIntoView() {},
      getContext: () => ({ measureText: (s) => ({ width: s.length }) }),
    };
  };
  global.document = { getElementById: (id) => (els[id] ||= element()), createElement: element, querySelectorAll: () => [] };
  const makeDoc = (str) => ({
    numPages: 1,
    getPage: async () => ({
      getTextContent: async () => ({ items: [{ str, transform: [10, 0, 0, 10, 0, 0], width: 100, height: 10 }], styles: {} }),
      getViewport: () => ({ convertToViewportPoint: (x, y) => [x, y] }),
    }),
  });
  let doc = makeDoc('ab ab ab');
  const viewer = { getDocument: () => doc, getPageElement: () => element(), getScale: () => 1, getCurrentPage: () => 1, getCurrentPath: () => 'a.pdf', isNative: () => false };
  const { setupPdfSearch } = await load('pdfSearch.js');
  els['pdf-search'] = element();
  els['pdf-search'].classList.add('hidden');
  const search = setupPdfSearch(viewer);
  assert.strictEqual(search.open(), true);
  const input = els['pdf-search-input'];
  const count = els['pdf-search-count'];
  const enter = (shiftKey) => input.listeners.keydown({ key: 'Enter', shiftKey, preventDefault() {} });
  input.value = 'ab';
  input.listeners.input();
  await tick();
  assert.strictEqual(count.textContent, '1 / 3');
  enter(true);
  assert.strictEqual(count.textContent, '3 / 3');
  enter(false);
  assert.strictEqual(count.textContent, '1 / 3');

  doc = makeDoc('ab');
  search.refresh();
  await tick();
  assert.strictEqual(count.textContent, '1 / 1');

  els['pdf-pane'].listeners.keydown({ key: 'Escape', preventDefault() {} });
  assert.ok(els['pdf-search'].classList.contains('hidden'));
  doc = null;
  assert.strictEqual(search.open(), false);
  const html = fs.readFileSync(path.join(__dirname, '../client/index.html'), 'utf8');
  for (const id of Object.keys(els)) assert.ok(html.includes(`id="${id}"`), id);
});
