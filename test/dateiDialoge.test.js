// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Eigene Dialoge in Baum, Verlauf und PDF (#271), Verlauf per Esc, Kopieren-Menü (#294).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const src = path.join(__dirname, '..', 'client', 'src');

// Modul mit Attrappen für seine Importe laden.
async function load(entry, fakes) {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(src, entry)], bundle: true, format: 'esm', write: false, logLevel: 'silent',
    plugins: [{
      name: 'fakes',
      setup(b) {
        b.onResolve({ filter: /./ }, (a) => (fakes[a.path] ? { path: a.path, namespace: 'fake' } : null));
        b.onLoad({ filter: /./, namespace: 'fake' }, (a) => ({ contents: fakes[a.path] }));
      },
    }],
  });
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text + `\n// ${Math.random()}`).toString('base64'));
}
const tick = () => new Promise((r) => setTimeout(r, 5));

function element() {
  const classes = new Set();
  const listeners = {};
  return {
    listeners, children: [], style: {}, dataset: {},
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c)),
    },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type, e = {}) { return Promise.all((listeners[type] || []).map((fn) => fn(e))); },
    appendChild(c) { this.children.push(c); return c; },
    append(...c) { this.children.push(...c); },
    setAttribute() {}, removeAttribute() {}, querySelector: () => null, querySelectorAll: () => [], focus() {}, contains: () => false,
    set innerHTML(v) { this.children.length = 0; },
  };
}

test('Keine alert/confirm/prompt in Baum-, Verlaufs- und PDF-Modulen', () => {
  for (const f of ['main', 'historyView', 'errorPanel', 'syncTex', 'fileTree', 'pdfViewer', 'pdfSearch', 'pdfZoom']) {
    const code = fs.readFileSync(path.join(src, `${f}.js`), 'utf8');
    assert.doesNotMatch(code, /(?<![\w.])(window\.)?(alert|confirm|prompt)\s*\(/, f);
  }
});

test('once: zweiter Aufruf bei offener Rückfrage tut nichts; Meldungsfilter schluckt Rauschen', async () => {
  const d = await load('dialogs.js', {});
  let release;
  let runs = 0;
  const fn = d.once(async () => { runs++; await new Promise((r) => { release = r; }); return true; });
  const first = fn();
  assert.strictEqual(await fn(), false);
  release();
  assert.strictEqual(await first, true);
  assert.strictEqual(runs, 1);
  d.setMessageFilter((text) => text === 'offline');
  global.document = { getElementById: () => { throw new Error('Dialog darf nicht aufgehen'); } };
  await d.showMessage({ title: 'x', text: 'offline' });
});

test('Verlauf: Esc schließt nur ohne Dialog darüber; Abbruch der Rückfrage ändert nichts', async () => {
  const els = {};
  const docListeners = [];
  let modalOpen = false;
  global.document = {
    getElementById: (id) => (els[id] ||= element()),
    createElement: element,
    createTextNode: (t) => ({ textContent: t }),
    addEventListener: (type, fn) => type === 'keydown' && docListeners.push(fn),
    querySelectorAll: () => [{ getClientRects: () => (modalOpen ? [1] : []) }],
  };
  const calls = (global.__calls = []);
  let answer;
  global.__confirm = () => new Promise((r) => { answer = r; });
  const { setupHistoryView } = await load('historyView.js', {
    './api.js': `export const getProjectId = () => 'p'; export const api = new Proxy({}, { get: (_, name) => async () => {
      globalThis.__calls.push(name); return name === 'getTrash' || name === 'listTrash' ? { items: [{ id: 'd/a', path: 'a', size: 1, deletedAt: '2026-01-01' }] } : { entries: [], tree: [] }; } });`,
    './dialogs.js': 'export const askConfirm = () => globalThis.__confirm(); export const askText = async () => null; export const showMessage = async () => {}; export const once = (fn) => { let b = false; return async () => { if (b) return; b = true; try { await fn(); } finally { b = false; } }; };',
    './fileTree.js': 'export const renderTree = () => {};',
  });
  const view = setupHistoryView();
  const esc = (defaultPrevented = false) => {
    const e = { key: 'Escape', defaultPrevented, preventDefault() { this.defaultPrevented = true; } };
    docListeners.forEach((fn) => fn(e));
    return e;
  };
  els['history-view'].classList.add('hidden');
  assert.strictEqual(esc().defaultPrevented, false);
  view.show();
  await tick();
  modalOpen = true;
  esc();
  assert.ok(view.isVisible());
  modalOpen = false;
  esc(true);
  assert.ok(view.isVisible());

  await els['history-tab-trash'].fire('click');
  await tick();
  const find = (el) => (el.textContent === 'Papierkorb leeren' ? el : (el.children || []).map(find).find(Boolean));
  const empty = find(els['history-snapshot-list']);
  assert.ok(empty, 'Knopf „Papierkorb leeren“');
  const running = empty.fire('click');
  empty.fire('click');
  answer(false);
  await running;
  assert.ok(!calls.includes('emptyTrash'));

  assert.strictEqual(esc().defaultPrevented, true);
  assert.ok(!view.isVisible());
});

test('Baum-Menü: Duplizieren/Ausschneiden/Kopieren/Einfügen, für Reviewer ausgeblendet, je Projekt', async () => {
  let items;
  global.__menu = (i) => { items = i; };
  const tree = await load('fileTree.js', { './dropdown.js': 'export const openDropdownAt = (x, y, items) => (globalThis.__menu(items), { addEventListener() {} });' });
  const rows = [];
  global.document = { createElement: () => { const e = element(); rows.push(e); return e; }, createElementNS: () => element(), body: element() };
  const container = element();
  const copies = [];
  const ctx = { onCopy: (from, to) => copies.push([from, to]), onMove: async () => true };
  tree.renderTree(container, [{ type: 'dir', name: 'kap', path: 'kap', children: [] }, { type: 'file', name: 'a.tex', path: 'a.tex' }], ctx);
  // Zeilen in Zeichenreihenfolge: Ordner „kap“, Datei „a.tex“.
  const open = (name) => rows.filter((r) => r.oncontextmenu)[name === 'kap' ? 0 : 1]
    .oncontextmenu({ preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0 });
  const item = (label) => items.find((i) => i.label === label);
  open('a.tex');
  for (const l of ['Duplizieren', 'Ausschneiden', 'Kopieren', 'Hier einfügen']) assert.strictEqual(item(l).write, true, l);
  assert.strictEqual(item('Hier einfügen').disabled, true);
  item('Duplizieren').onClick();
  item('Kopieren').onClick();
  open('kap');
  assert.strictEqual(item('Hier einfügen').disabled, false);
  await item('Hier einfügen').onClick();
  assert.deepStrictEqual(copies, [['a.tex', ''], ['a.tex', 'kap']]);
  tree.resetTreeSelection();
  open('kap');
  assert.strictEqual(item('Hier einfügen').disabled, true);
  const css = fs.readFileSync(path.join(src, '..', 'style.css'), 'utf8');
  assert.match(css, /\.role-reviewer \.write-action[^{]*\{\s*display:\s*none/);
});
