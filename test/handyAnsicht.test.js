// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #269: Unter 800 px nur eine Ansicht (Dateien | Code | PDF), Zeilenaktionen im ⋮-Menü.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const client = path.join(__dirname, '..', 'client');
const read = (f) => fs.readFileSync(path.join(client, f), 'utf8').replace(/\r\n/g, '\n');
const html = read('index.html');

test('Umschalter der Panels zeigen ein nur verdecktes Panel, statt es zu schließen', async () => {
  const { isShown } = await bundle(`export * from './mobileView.js';`);
  const panel = Object.assign(element(), { checkVisibility: () => false });
  assert.strictEqual(isShown(panel), false, 'offen, aber andere Ansicht');
  panel.checkVisibility = (o) => o.visibilityProperty;
  assert.strictEqual(isShown(panel), true);
  panel.classList.add('hidden');
  assert.strictEqual(isShown(panel), false);
  for (const f of ['aiPanel', 'commentsPanel', 'reviewPanel', 'searchPanel', 'errorPanel']) assert.match(read(`src/${f}.js`), /\(isShown\(panel\)/, f);
});

// Bündel mit Attrappen für einzelne Importe.
async function bundle(contents, fakes = {}) {
  const { outputFiles } = await esbuild.build({
    stdin: { contents, resolveDir: path.join(client, 'src') },
    bundle: true, format: 'esm', write: false, logLevel: 'silent',
    plugins: [{ name: 'fakes', setup(b) {
      b.onResolve({ filter: /./ }, (a) => (fakes[a.path] ? { path: a.path, namespace: 'fake' } : null));
      b.onLoad({ filter: /./, namespace: 'fake' }, (a) => ({ contents: fakes[a.path] }));
    } }],
  });
  // Kommentar je Aufruf: sonst liefert import() dasselbe Modul noch einmal.
  return import('data:text/javascript,' + encodeURIComponent(`${outputFiles[0].text}\n//${Math.random()}`));
}

function element() {
  const classes = new Set();
  const listeners = {};
  const e = {
    children: [], dataset: {}, style: {}, attrs: {}, textContent: '', value: '', className: '', title: '',
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (c) => classes.has(c), toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c)),
    },
    setAttribute(k, v) { e.attrs[k] = String(v); },
    addEventListener(type, fn) { listeners[type] = fn; },
    appendChild(n) { e.children.push(n); return n; },
    append(...n) { e.children.push(...n); },
    click: () => listeners.click?.({ stopPropagation() {}, currentTarget: e, target: e }),
    contains: () => false,
    querySelector: () => element(),
    querySelectorAll: () => [],
    set innerHTML(_) { e.children = []; },
  };
  return e;
}

function fakeDom() {
  const els = {};
  const buttons = ['files', 'code', 'pdf'].map((v) => Object.assign(element(), { dataset: { view: v } }));
  global.document = {
    // Nur IDs aus index.html: ein Tippfehler im Modul fällt so auf.
    getElementById: (id) => (html.includes(`id="${id}"`) ? (els[id] ||= element()) : null),
    createElement: element,
    querySelectorAll: (sel) => (sel === '#view-switch button' ? buttons : []),
    addEventListener() {},
  };
  return { els, buttons, app: document.getElementById('app') };
}

test('Umschalter: echte Knöpfe mit aria-pressed, Viewport für Handys gesetzt', () => {
  const nav = html.match(/<nav id="view-switch"[\s\S]*?<\/nav>/)[0];
  assert.deepStrictEqual([...nav.matchAll(/<button type="button" data-view="(\w+)" aria-pressed/g)].map((m) => m[1]), ['files', 'code', 'pdf']);
  assert.match(html, /name="viewport" content="width=device-width/);
});

test('Umschalter und Panels bestimmen die Ansicht', async () => {
  const { els, buttons, app } = fakeDom();
  let notify;
  const observed = [];
  global.MutationObserver = class { constructor(fn) { notify = fn; } observe(el) { observed.push(el); } };
  const pane = element();
  const sidebar = document.getElementById('sidebar');
  sidebar.querySelectorAll = () => [pane];
  const { setupMobileView } = await bundle(`export * from './mobileView.js';`);
  let activated = 0;
  setupMobileView({ isCollapsed: () => true, activate: () => activated++ });
  assert.deepStrictEqual(observed, [sidebar, pane]);

  buttons[2].click();
  assert.strictEqual(app.dataset.view, 'pdf');
  assert.deepStrictEqual(buttons.map((b) => b.attrs['aria-pressed']), ['false', 'false', 'true']);
  buttons[0].click();
  assert.strictEqual(activated, 1, 'eingeklappte Seitenleiste wird geöffnet');

  app.dataset.view = 'code';
  notify([{ target: pane, oldValue: 'rail-pane hidden' }]);
  assert.strictEqual(app.dataset.view, 'files', 'Panel geht auf');
  sidebar.classList.add('is-collapsed');
  notify([{ target: sidebar, oldValue: '' }]);
  assert.strictEqual(app.dataset.view, 'code', 'Panel geschlossen');
  app.dataset.view = 'pdf';
  notify([{ target: sidebar, oldValue: '' }]);
  notify([{ target: pane, oldValue: 'rail-pane' }]);
  assert.strictEqual(app.dataset.view, 'pdf', 'Klassenwechsel ohne Auf/Zu ändert nichts');

  els['btn-dash-menu'].click();
  assert.strictEqual(els['btn-dash-menu'].attrs['aria-expanded'], 'true');
  els['btn-dash-menu'].click();
  assert.strictEqual(els['btn-dash-menu'].attrs['aria-expanded'], 'false');
});

test('SyncTeX und Fehleransicht wechseln die Ansicht', async () => {
  const { els, app } = fakeDom();
  const { setupSyncTex } = await bundle(`export * from './syncTex.js';`, {
    './api.js': `export const api = { forwardSync: async () => ({ page: 1 }), inverseSync: async () => ({ file: 'a.tex', line: 3 }) };`,
    './dialogs.js': `export const showMessage = () => {};`,
  });
  const jumps = [];
  const sync = setupSyncTex({
    editorMgr: { view: { state: { doc: { lineAt: () => ({ number: 1 }) }, selection: { main: { head: 0 } } } } },
    pdfViewer: { jumpToPoint: () => jumps.push(app.dataset.view) },
    getActivePath: () => 'a.tex',
    onJumpToCode: (f, l) => jumps.push(`${f}:${l}`),
  });
  app.dataset.view = 'code';
  await sync.syncToPdf();
  await sync.handlePdfDoubleClick(1, 2, 3);
  assert.deepStrictEqual(jumps, ['pdf', 'a.tex:3'], 'PDF ist sichtbar, bevor dorthin gescrollt wird');

  const { setupErrorPanel } = await bundle(`export * from './errorPanel.js';`, {
    './api.js': `export const api = {};`,
    './dialogs.js': `export const showMessage = () => {};`,
  });
  app.dataset.view = 'code';
  setupErrorPanel({ onJumpTo() {} }).show();
  assert.strictEqual(app.dataset.view, 'pdf');
  assert.ok(!els['log-panel'].classList.contains('hidden'));
});

test('Datei öffnen und Sprünge -> Code, Kompilieren -> PDF', () => {
  // main.js und editor.js lassen sich ohne Browser nicht laden: Verdrahtung am Quelltext prüfen.
  const main = read('src/main.js');
  assert.match(main, /async function openFile\(path, line, \{ keepView = false \} = \{\}\) \{\n {2}if \(!keepView\) showView\('code'\);/);
  assert.match(main, /els\.compileBtn\.addEventListener\('click', async \(\) => \{\n {2}showView\('pdf'\);/);
  assert.match(read('src/editor.js'), /function jumpToRange\(from, to\) \{\n {4}showView\('code'\)/);
});

test('Ab 800 px keine Wirkung: Regeln zur Ansicht stehen nur in der Media-Query', () => {
  const css = read('style.css');
  const start = css.indexOf('@media (max-width: 799.98px){');
  assert.ok(start > 0);
  const before = css.slice(0, start).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(before, /data-view|dash-open/);
  assert.match(before, /#view-switch, #btn-dash-menu, \.project-actions \.row-more\{ display: none; \}/);
  const after = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.strictEqual(after.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '').trim(), '', 'nach dem Block nichts außerhalb von Media-Queries');
});

test('Dashboard: ⋮-Menü bietet genau die Aktionen der Zeile, geteilte Projekte nur ihre', async () => {
  const { els } = fakeDom();
  global.menus = [];
  global.opened = [];
  const { setupProjectsView } = await bundle(`export * from './projectsView.js';`, {
    './api.js': `export const api = { listProjects: async () => ({
      localProjects: [{ name: 'Eigen', id: 'p1' }],
      sharedProjects: [{ name: 'Lesen', id: 'p2', owner: 'x@example.test', role: 'viewer' }, { name: 'Kommentar', id: 'p3', owner: 'y@example.test', role: 'reviewer' }],
      archivedProjects: [], trashedProjects: [], labels: { labels: [], assign: {} }, labelColors: [],
    }) };`,
    './dialogs.js': `export const askText = async () => null, askConfirm = async () => false, showMessage = async () => {};`,
    './dropdown.js': `export const toggleDropdown = (anchor, items) => globalThis.menus.push(items);`,
  });
  global.fetch = async () => ({ ok: false, json: async () => ({}) });
  document.querySelectorAll = () => [];
  const view = setupProjectsView({ onOpenProject: (id) => global.opened.push(id), currentUser: {} });
  await view.refresh();

  const menuOf = (name) => {
    const row = els['projects-table-body'].children.find((tr) => tr.children[1].textContent === name);
    row.children[4].children.at(-1).click();
    return global.menus.at(-1);
  };
  assert.deepStrictEqual(menuOf('Eigen').map((i) => i.label), ['Öffnen', 'Umbenennen', 'Kopieren', 'Als .zip herunterladen', 'PDF herunterladen', 'Archivieren', 'In Papierkorb', 'Labels']);
  for (const name of ['Lesen', 'Kommentar']) assert.deepStrictEqual(menuOf(name).map((i) => i.label), ['Öffnen', 'Labels'], name);
  menuOf('Lesen')[0].onClick();
  assert.deepStrictEqual(global.opened, ['p2']);
});
