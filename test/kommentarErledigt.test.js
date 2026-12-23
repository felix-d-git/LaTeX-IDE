// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #271/#294: Kommentare erledigen, „bearbeitet von“, gelöschter Text, \ref aus dem offenen Dokument,
// Editing/Reviewing merken, Offline-Ereignisse, ausgeblendete Schreibaktionen.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { register } = require('node:module');
const esbuild = require('esbuild');
const { startServer, client, adminAndUser, rootOf } = require('./_server');

register(
  'data:text/javascript,' +
    encodeURIComponent(`export async function load(url, c, next) {
      if (!url.includes('/client/src/')) return next(url, c);
      if (!url.endsWith('.json')) return next(url, { ...c, format: 'module' });
      // lang/en.json: esbuild importiert JSON ohne Attribut, Node nicht.
      const r = await next(url, { ...c, format: 'json', importAttributes: { type: 'json' } });
      return { format: 'module', shortCircuit: true, source: 'export default ' + r.source };
    }`)
);
const SRC = path.join(__dirname, '..', 'client', 'src');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'client', f), 'utf8');
const load = (file) => import(pathToFileURL(path.join(SRC, file)).href);

// Bündel mit Attrappen; alle Module teilen sich eine Yjs-Instanz mit dem Test.
async function bundle(contents, fakes) {
  const { outputFiles } = await esbuild.build({
    stdin: { contents, resolveDir: SRC },
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{ name: 'fakes', setup(b) {
      b.onResolve({ filter: /./ }, (a) => (fakes[a.path] ? { path: a.path, namespace: 'fake' } : null));
      b.onLoad({ filter: /./, namespace: 'fake' }, (a) => ({ contents: fakes[a.path] }));
    } }],
  });
  return import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
}

test('Server: erledigen/öffnen je Rolle, Vorschläge ausgenommen, „bearbeitet von“ nur aus der Sitzung', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const { admin, user } = await adminAndUser(srv, 'kommentator');
  const created = (await admin.call('POST', '/api/projects/create', { name: 'Erledigt' })).body;
  const root = rootOf(srv, created);
  const pid = { 'X-Project-Id': (await admin.call('POST', '/api/projects/open', { root })).body.projectId };
  const add = async (who, text) => (await who.call('POST', '/api/comments', { path: 'main.tex', from: 0, to: 4, anchorText: 'x', text, resolved: true, editedBy: { name: 'fake' } }, pid)).body.comment;
  const list = async () => (await admin.call('GET', '/api/comments', undefined, pid)).body.comments['main.tex'];
  const resolve = (who, id, resolved) => who.call('POST', `/api/comments/${id}/resolve`, { path: 'main.tex', resolved }, pid);

  const c = await add(admin, 'vom Eigentümer');
  assert.ok(!('resolved' in c) && !('editedBy' in c), 'Felder kommen nie aus dem Request');
  assert.notStrictEqual((await resolve(user, c.id, true)).status, 200, 'ohne Freigabe');
  assert.strictEqual((await admin.call('POST', '/api/share', { login: 'kommentator', role: 'reviewer' }, pid)).status, 200);

  assert.strictEqual((await resolve(user, c.id, true)).body.comment.resolved, true, 'Kommentierende dürfen');
  assert.strictEqual((await list())[0].resolved, true);
  assert.ok(!('resolved' in (await resolve(admin, c.id, false)).body.comment));
  assert.strictEqual((await resolve(admin, c.id, 'ja')).status, 400);
  assert.strictEqual((await resolve(admin, 'gibt-es-nicht', true)).status, 404);

  // Vorschlag (kommt per MCP): direkt in die Datei schreiben
  const file = path.join(root, '.latex-ide-comments.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data['main.tex'].push({ id: 'v', from: 0, to: 1, anchorText: 'x', text: 'v', suggestion: { oldText: 'x', newText: 'y' } });
  fs.writeFileSync(file, JSON.stringify(data));
  assert.strictEqual((await resolve(admin, 'v', true)).status, 409);

  // „bearbeitet von“: Owner ändert fremden Kommentar und Antwort
  const fremd = await add(user, 'vom Kommentator');
  const by = { id: 'gefaelscht', name: 'gefaelscht' };
  const edited = (await admin.call('PATCH', `/api/comments/${fremd.id}`, { path: 'main.tex', text: 'neu', editedBy: by }, pid)).body.comment;
  assert.strictEqual(edited.editedBy.name, 'admin');
  const own = (await user.call('PATCH', `/api/comments/${fremd.id}`, { path: 'main.tex', text: 'wieder ich', editedBy: by }, pid)).body.comment;
  assert.ok(own.editedAt && !('editedBy' in own), 'eigener Beitrag: wie bisher nur „bearbeitet“');
  const r = (await user.call('POST', `/api/comments/${fremd.id}/replies`, { path: 'main.tex', text: 'a' }, pid)).body.comment.replies[0];
  const reply = (await admin.call('PATCH', `/api/comments/${fremd.id}/replies/${r.id}`, { path: 'main.tex', text: 'b' }, pid)).body.comment.replies[0];
  assert.strictEqual(reply.editedBy.name, 'admin');
});

test('gelöschter Text: markiert, mit Anker an der Stelle, ohne Anker ohne Stelle; Erledigte ohne Markierung', async () => {
  globalThis.document = { documentElement: { style: {} } };
  const c = await bundle("export * from './comments.js'; export * as Y from 'yjs'; export { EditorState } from '@codemirror/state';", {
    './collab.js': 'export const getSession = () => globalThis.__session;',
    './api.js': "export const api = { getComments: async () => ({ comments: { 'a.tex': globalThis.__comments } }) };",
  });
  const ydoc = new c.Y.Doc();
  const ytext = ydoc.getText('content');
  ytext.insert(0, 'eins zwei drei');
  globalThis.__session = { ydoc, ytext };
  globalThis.__comments = [
    { id: 'a', from: 5, to: 9, anchorText: 'zwei', text: 'x' },
    { id: 'b', from: 0, to: 4, anchorText: 'weg!', text: 'x' }, // nie verankert
    { id: 'c', from: 10, to: 14, anchorText: 'drei', text: 'x', resolved: true },
  ];
  const viewer = c.createCommentsManager({ canAnchor: () => false });
  await viewer.loadAll();
  viewer.getForFile('a.tex');
  assert.strictEqual(ydoc.getMap('anchors').size, 0, 'Nur lesen schreibt keine Anker');
  const m = c.createCommentsManager();
  await m.loadAll();
  assert.deepStrictEqual(m.getForFile('a.tex').map((k) => !!k.deleted), [false, true, false]);
  ytext.delete(5, 5); // "zwei " weg
  const [a, b] = m.getForFile('a.tex');
  assert.deepStrictEqual([a.deleted, a.lost, a.from, a.to], [true, undefined, 5, 5]);
  assert.deepStrictEqual([b.deleted, b.lost], [true, true]);

  const field = c.commentField(m.getForFile('a.tex'));
  const marks = [];
  const state = c.EditorState.create({ doc: ytext.toString(), extensions: [field] });
  state.field(field).between(0, state.doc.length, (from, to, deco) => { marks.push(deco.spec.attributes['data-comment-id']); });
  assert.deepStrictEqual(marks, [], 'weder gelöschte noch erledigte werden markiert');
});

// Minimaler DOM für das Kommentar-Panel.
function fakeDom() {
  const node = (tag = 'div') => {
    const n = {
      tag, children: [], dataset: {}, listeners: {}, className: '', textContent: '', value: '', checked: false,
      classList: {
        has: (c) => n.className.split(' ').includes(c),
        contains: (c) => n.classList.has(c),
        add: (c) => n.classList.toggle(c, true),
        remove: (c) => n.classList.toggle(c, false),
        toggle(c, on = !n.classList.has(c)) { n.className = [...n.className.split(' ').filter((x) => x && x !== c), ...(on ? [c] : [])].join(' '); },
      },
      append: (...k) => n.children.push(...k),
      appendChild: (k) => (n.children.push(k), k),
      addEventListener: (e, fn) => (n.listeners[e] = fn),
      querySelector: () => null,
      setAttribute() {},
      set innerHTML(v) { n.children = []; n.textContent = v; },
    };
    return n;
  };
  const byId = {};
  return { documentElement: { style: {} }, createElement: node, getElementById: (id) => (byId[id] ||= node()) };
}
const all = (n, out = []) => {
  for (const k of n.children) if (typeof k === 'object') { out.push(k); all(k, out); }
  return out;
};

test('Panel: Erledigte ausgeblendet mit Umschalter, „bearbeitet von“, Klick ohne Stelle gibt Hinweis', async () => {
  globalThis.document = fakeDom();
  globalThis.__messages = [];
  const { setupCommentsPanel } = await bundle("export * from './commentsPanel.js';", {
    './dialogs.js': 'export const showMessage = async ({ text }) => globalThis.__messages.push(text);',
  });
  const at = '2026-01-01T10:00:00Z';
  const comments = [
    { id: 'o', from: 0, to: 0, text: 'offen', author: { id: '2', name: 'bob' }, createdAt: at, editedAt: at, editedBy: { name: 'alice' }, deleted: true, lost: true },
    { id: 'e', from: 1, to: 2, text: 'fertig', resolved: true, createdAt: at, replies: [] },
  ];
  const jumps = [];
  let role = 'owner';
  const panel = setupCommentsPanel({
    commentsManager: { getForFile: () => comments },
    editorMgr: { view: { state: { readOnly: false, doc: { length: 9 } } }, jumpToRange: (...a) => jumps.push(a) },
    currentUser: { id: '1' },
    getActivePath: () => 'kap/main.tex',
    getRole: () => role,
  });
  const $ = (id) => document.getElementById(id);
  const items = () => $('comments-list').children.map((n) => n.dataset.commentId);
  panel.renderList();
  assert.deepStrictEqual(items(), ['o']);
  assert.strictEqual($('comments-resolved-label').textContent, 'Erledigte anzeigen (1)');
  assert.strictEqual($('comments-file-label').title, 'kap/main.tex');
  const texts = all($('comments-list')).map((n) => n.textContent);
  assert.ok(texts.some((x) => x.includes('(bearbeitet von alice)')), texts.join('|'));
  assert.ok(texts.includes('Text wurde gelöscht') && texts.includes('Erledigt'));
  $('comments-list').children[0].listeners.click();
  assert.strictEqual(jumps.length, 0);
  assert.match(globalThis.__messages[0], /gelöscht/);

  $('comments-show-resolved').checked = true;
  $('comments-show-resolved').listeners.change();
  assert.deepStrictEqual(items(), ['o', 'e']);
  assert.ok(all($('comments-list')).some((n) => n.textContent === 'Wieder öffnen'));

  role = 'viewer';
  panel.renderList();
  assert.deepStrictEqual(items(), ['o', 'e'], 'Nur lesen: Kommentare bleiben sichtbar');
  const controls = all($('comments-list')).map((n) => n.textContent).filter((x) => ['Antworten', 'Erledigt', 'Wieder öffnen', 'Bearbeiten', 'Löschen'].includes(x));
  assert.deepStrictEqual(controls, []);
  assert.ok($('btn-add-comment').classList.has('hidden'));
  panel.triggerAddComment();
  assert.match(globalThis.__messages.at(-1), /nur lesen/);
});

test('\\ref: Labels aus dem offenen Dokument, ohne Dubletten, Kommentare und verbatim', async () => {
  const { latexCompletionSource, docLabels } = await load('latexCompletions.js');
  const { EditorState } = await import('@codemirror/state');
  const { CompletionContext } = await import('@codemirror/autocomplete');
  const doc = [
    '\\label{neu} 50\\% \\label{nach-prozent}',
    '% \\label{kommentiert}',
    'a\\\\% \\label{auch-kommentiert}',
    '\\verb|\\label{verb}|',
    '\\begin{verbatim}\n\\label{wortlich}\n\\end{verbatim}',
    '\\label{sec:a}',
  ].join('\n');
  assert.deepStrictEqual(docLabels(doc), ['neu', 'nach-prozent', 'sec:a']);
  globalThis.document = { cookie: '', documentElement: { style: {} } };
  globalThis.window = { dispatchEvent() {} };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ labels: ['sec:a', 'fern'], bibKeys: [] });
  try {
    for (const cmd of ['ref', 'eqref', 'cref', 'autoref']) {
      const text = `${doc}\n\\${cmd}{`;
      const r = await latexCompletionSource(new CompletionContext(EditorState.create({ doc: text }), text.length, false));
      assert.deepStrictEqual(r.options.map((o) => o.label), ['fern', 'nach-prozent', 'neu', 'sec:a'], cmd);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Editing/Reviewing: je Projekt gemerkt, Rolle hat Vorrang', async () => {
  const { storedReviewMode, storeReviewMode } = await bundle("export * from './editorCommands.js';", { './dialogs.js': 'export const askText = 0;' });
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  storeReviewMode('p1', 'reviewing');
  assert.strictEqual(storedReviewMode('p1', 'editor'), 'reviewing');
  assert.strictEqual(storedReviewMode('p2', 'owner'), 'editing');
  assert.strictEqual(storedReviewMode('p1', 'reviewer'), 'editing');
  assert.strictEqual(storedReviewMode('p1', 'viewer'), 'editing');
  delete globalThis.localStorage;
  assert.strictEqual(storedReviewMode('p1', 'owner'), 'editing', 'ohne localStorage kein Fehler');
});

test('Offline-Balken: offline sofort, online erst wenn der Server antwortet', async (t) => {
  const events = {};
  const banner = fakeDom().createElement();
  const textEl = { textContent: '' };
  banner.querySelector = (s) => (s === '.offline-banner-text' ? textEl : { addEventListener() {} });
  globalThis.document = { documentElement: { style: {} }, createElement: () => banner, getElementById: () => ({ appendChild() {} }) };
  globalThis.window = { addEventListener: (e, fn) => (events[e] = fn) };
  Object.defineProperty(globalThis, 'location', { value: { hostname: 'server.example.test' }, configurable: true });
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  let up = false;
  globalThis.fetch = async (url, init) => {
    if (init && !up) throw new Error('weg'); // probe (cache: no-store)
    return Response.json({ desktop: false });
  };
  const { offlineBanner } = await load('offlineBanner.js');
  const tick = () => new Promise((r) => setImmediate(r));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  events.offline();
  assert.ok(offlineBanner.isOffline() && !banner.classList.contains('hidden'), 'sofort');
  events.online();
  await tick();
  assert.ok(offlineBanner.isOffline(), 'Netz da, Server noch nicht');
  up = true;
  t.mock.timers.tick(3000);
  await tick();
  await tick();
  assert.ok(!offlineBanner.isOffline());

  offlineBanner.set(true, 'collab');
  events.offline();
  events.online();
  await tick();
  await tick();
  assert.ok(offlineBanner.isOffline(), 'WebSocket noch getrennt: Balken bleibt');
});

test('Rolle „Kommentieren“: schreibende Dateiaktionen tragen write-action', () => {
  const html = read('index.html');
  for (const id of ['btn-tree-new-file', 'btn-tree-new-folder', 'btn-tree-upload']) assert.match(html, new RegExp(`id="${id}"[^>]*class="write-action"`));
  assert.match(read('style.css'), /\.role-reviewer \.write-action\{ display: none; \}/);
  const menu = read('src/menuBar.js');
  for (const label of ['New file…', 'New folder…', 'Upload file…']) assert.ok(menu.includes(`{ write: true, label: '${label}'`), label);
  const tree = read('src/fileTree.js');
  for (const label of ["'Rename'", "'Set as main document'", "'Delete'", "'New file'", "'New folder'", "'Upload'"]) {
    assert.match(tree, new RegExp(`write: true,\\s+label: ${label}`), label);
  }
  assert.match(read('src/dropdown.js'), /item\.write \? ' write-action'/);
});

test('keine nativen Dialoge in den Kommentar-/Editor-Modulen', () => {
  for (const f of ['commentsPanel', 'comments', 'collab', 'offlineBanner', 'ai', 'aiPanel', 'clipboard', 'latexCompletions', 'editor', 'editorCommands', 'editorToolbar']) {
    assert.doesNotMatch(read(`src/${f}.js`), /\b(alert|confirm|prompt)\(/, f);
  }
});
