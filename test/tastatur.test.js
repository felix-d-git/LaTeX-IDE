// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #268: Dateibaum per Tastatur, Namen für Icon-Knöpfe, aria-sort in der Projektliste.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const load = async (file) => {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(__dirname, '../client/src', file)], bundle: true, format: 'esm', write: false });
  return import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
};
const html = fs.readFileSync(path.join(__dirname, '../client/index.html'), 'utf8');

// Nur so viel DOM, wie renderTree und openDropdownAt brauchen.
function fakeDom() {
  const doc = { activeElement: null, addEventListener() {}, removeEventListener() {} };
  const matches = (n, sel) => {
    const [, cls, attr] = sel.match(/^\.([\w-]+)(?:\[(\w+)\])?$/);
    return n.className.split(' ').includes(cls) && (!attr || !!n[attr]);
  };
  const node = (tag = 'div') => {
    const n = {
      tag, children: [], parent: null, dataset: {}, attrs: {}, listeners: {}, style: {}, className: '', textContent: '', hidden: false, tabIndex: undefined,
      offsetWidth: 0, offsetHeight: 0,
      classList: {
        contains: (c) => n.className.split(' ').includes(c),
        add: (c) => n.classList.contains(c) || (n.className += ' ' + c),
        remove: (c) => (n.className = n.className.split(' ').filter((x) => x !== c).join(' ')),
      },
      appendChild(k) { k.parent = n; n.children.push(k); return k; },
      remove() { n.parent.children = n.parent.children.filter((k) => k !== n); n.parent = null; },
      set innerHTML(v) { for (const k of n.children) k.parent = null; n.children = []; if (doc.activeElement && !doc.body.contains(doc.activeElement)) doc.activeElement = doc.body; },
      setAttribute: (k, v) => (n.attrs[k] = v),
      getAttribute: (k) => n.attrs[k] ?? null,
      addEventListener: (e, fn) => (n.listeners[e] ||= []).push(fn),
      contains: (x) => !!x && (x === n || n.contains(x.parent)),
      closest: (sel) => (matches(n, sel) ? n : n.parent ? n.parent.closest(sel) : null),
      querySelectorAll(sel) {
        // Selektorlisten (Dropdown) nicht nötig: nur einfache Klassen
        return n.children.flatMap((k) => [...(matches(k, sel) ? [k] : []), ...k.querySelectorAll(sel)]);
      },
      focus() { doc.activeElement = n; for (let p = n; p; p = p.parent) p.onfocusin?.({ target: n }); },
      click() { for (const fn of n.listeners.click || []) fn({ stopPropagation() {}, stopImmediatePropagation() {} }); n.onclick?.({ stopPropagation() {} }); },
      getBoundingClientRect: () => ({ left: 0, bottom: 0 }),
    };
    return n;
  };
  doc.createElement = node;
  doc.body = node('body');
  return doc;
}

const file = (p) => ({ type: 'file', path: p, name: p.split('/').pop() });
const dir = (p, ...children) => ({ type: 'dir', path: p, name: p, children });

async function setup() {
  globalThis.document = fakeDom();
  globalThis.window = { innerWidth: 1000, innerHeight: 800 };
  const mod = await load('fileTree.js');
  const box = document.body.appendChild(document.createElement('div'));
  const editor = document.body.appendChild(document.createElement('div'));
  const opened = [];
  const ctx = { activePath: 'b.tex', onOpen: (p) => opened.push(p), onSetMain() {} };
  const rows = () => box.querySelectorAll('.tree-row');
  const row = (p) => rows().find((r) => r.dataset.path === p);
  const stops = () => rows().filter((r) => r.tabIndex === 0).map((r) => r.dataset.path);
  const key = (k, extra) => {
    let prevented = false;
    box.onkeydown({ key: k, target: document.activeElement, preventDefault: () => (prevented = true), ...extra });
    return prevented;
  };
  const focused = () => document.activeElement.dataset.path;
  return { ...mod, box, editor, ctx, opened, rows, row, stops, key, focused };
}

const TREE = [dir('kap', file('kap/a.tex')), file('b.tex'), file('c.tex')];

test('Baum: Rollen, ein Tab-Stopp, Menüknöpfe nicht in der Tab-Reihenfolge', async () => {
  const t = await setup();
  t.renderTree(t.box, TREE, t.ctx);
  assert.strictEqual(t.box.attrs.role, 'tree');
  assert.deepStrictEqual(t.rows().map((r) => [r.attrs.role, r.attrs['aria-level']]), [['treeitem', '1'], ['treeitem', '2'], ['treeitem', '1'], ['treeitem', '1']]);
  assert.strictEqual(t.row('kap').attrs['aria-expanded'], 'true');
  assert.strictEqual(t.row('b.tex').attrs['aria-selected'], 'true');
  assert.strictEqual(t.row('c.tex').attrs['aria-selected'], 'false');
  assert.strictEqual(t.box.querySelectorAll('.tree-children')[0].attrs.role, 'group');
  assert.deepStrictEqual(t.stops(), ['b.tex']);
  assert.ok(t.box.querySelectorAll('.tree-menu-btn').every((b) => b.tabIndex === -1));
});

test('Baum: Pfeile, Pos1/Ende, Auf-/Zuklappen, Enter/Leertaste', async () => {
  const t = await setup();
  t.renderTree(t.box, TREE, t.ctx);
  t.row('b.tex').focus();
  const press = (k, at) => {
    assert.ok(t.key(k), k);
    assert.strictEqual(t.focused(), at, k);
    assert.deepStrictEqual(t.stops(), [at]);
  };
  press('Home', 'kap');
  press('ArrowUp', 'kap');
  press('ArrowRight', 'kap/a.tex'); // offen → erstes Kind
  press('ArrowLeft', 'kap'); // Datei → Elternordner
  press('ArrowLeft', 'kap'); // zuklappen
  assert.strictEqual(t.row('kap').attrs['aria-expanded'], 'false');
  press('ArrowDown', 'b.tex'); // zugeklappte Zeilen werden übersprungen
  press('ArrowUp', 'kap');
  press('ArrowRight', 'kap'); // aufklappen
  assert.strictEqual(t.row('kap').attrs['aria-expanded'], 'true');
  press(' ', 'kap');
  assert.strictEqual(t.row('kap').attrs['aria-expanded'], 'false');
  press('End', 'c.tex');
  press('Enter', 'c.tex');
  assert.deepStrictEqual(t.opened, ['c.tex']);
  assert.strictEqual(t.key('a'), false);
  assert.strictEqual(t.key('ArrowDown', { ctrlKey: true }), false);
  // Eingabefeld o. Ä. im Baum: Tasten bleiben dort
  assert.strictEqual(t.key('Enter', { target: document.createElement('input') }), false);
});

test('Baum: Fokus übersteht den Neuaufbau, wird aber nie geholt', async () => {
  const t = await setup();
  t.renderTree(t.box, TREE, t.ctx);
  t.row('b.tex').focus();
  t.renderTree(t.box, TREE, t.ctx);
  assert.strictEqual(document.activeElement, t.row('b.tex'));
  t.renderTree(t.box, [TREE[0], file('c.tex')], t.ctx); // b gelöscht
  assert.strictEqual(document.activeElement, t.row('c.tex'));
  t.treeRenamed(t.box, 'c.tex', 'z.tex');
  t.renderTree(t.box, [TREE[0], file('neu.tex'), file('z.tex')], t.ctx);
  assert.strictEqual(document.activeElement, t.row('z.tex'));
  t.editor.focus();
  t.renderTree(t.box, TREE, t.ctx);
  assert.strictEqual(document.activeElement, t.editor);
  assert.deepStrictEqual(t.stops(), ['b.tex']);
});

test('Baum: Umschalt+F10 öffnet das Menü, Schließen gibt den Fokus an die Zeile zurück', async () => {
  const t = await setup();
  t.renderTree(t.box, TREE, t.ctx);
  t.row('b.tex').focus();
  assert.ok(t.key('F10', { shiftKey: true }));
  const menu = document.body.children.at(-1);
  assert.match(menu.className, /context-menu/);
  assert.strictEqual(document.activeElement, menu.querySelectorAll('.ui-dropdown-item')[0]);
  menu.querySelectorAll('.ui-dropdown-item')[0].click(); // Download → Menü zu
  assert.strictEqual(document.activeElement, t.row('b.tex'));
});

test('index.html: jeder Knopf ohne sichtbaren Text hat ein aria-label (= data-tip)', () => {
  const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
  assert.ok(buttons.length > 100);
  const missing = buttons
    .filter(([, attrs, body]) => !/[\p{L}\p{N}]/u.test(body.replace(/<[^>]*>|&\w+;/g, '')) && !/\saria-label="[^"]+"/.test(attrs))
    .map(([, attrs]) => attrs.trim());
  assert.deepStrictEqual(missing, []);
  for (const [, attrs] of buttons) {
    const tip = attrs.match(/data-tip="([^"]*)"/);
    if (tip) assert.strictEqual(attrs.match(/aria-label="([^"]*)"/)?.[1], tip[1]);
  }
});

test('Projektliste: Spaltenköpfe sind Knöpfe, aria-sort folgt der Sortierung', () => {
  for (const key of ['name', 'lastModified']) assert.match(html, new RegExp(`<th data-sort="${key}"[^>]*aria-sort="\\w+"><button type="button">`));
  // updateSortArrows aus projectsView.js, ohne das ganze Dashboard aufzubauen
  const src = fs.readFileSync(path.join(__dirname, '../client/src/projectsView.js'), 'utf8');
  const fn = src.match(/function updateSortArrows\(\) \{[\s\S]*?\n {2}\}/)[0];
  const headers = ['name', 'lastModified'].map((sort) => ({ dataset: { sort }, arrow: {}, attrs: {}, querySelector() { return this.arrow; }, setAttribute(k, v) { this.attrs[k] = v; } }));
  const update = (sortKey, sortDir) => {
    new Function('sortHeaders', 'sortKey', 'sortDir', `${fn}; updateSortArrows();`)(headers, sortKey, sortDir);
    return headers.map((h) => h.attrs['aria-sort']);
  };
  assert.deepStrictEqual(update('lastModified', -1), ['none', 'descending']);
  assert.deepStrictEqual(update('name', 1), ['ascending', 'none']);
  assert.deepStrictEqual(update('name', -1), ['descending', 'none']);
});
