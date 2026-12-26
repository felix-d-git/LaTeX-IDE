// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #274: Vorschläge annehmen/ablehnen trifft keinen fremden Text (mehrere Bearbeiter).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { startServer, adminAndUser, rootOf } = require('./_server');

const FAKES = {
  './collab.js': 'export const getSession = () => globalThis.__session; export const getMe = () => globalThis.__me;',
  './api.js': 'export const api = new Proxy({}, { get: (t, k) => (...a) => globalThis.__api[k](...a) });',
};

// Ein Bündel: trackChanges + comments teilen sich dieselbe Yjs-Instanz wie der Test.
let client;
async function load() {
  if (client) return client;
  const src = (f) => JSON.stringify(path.join(__dirname, '../client/src', f).replace(/\\/g, '/'));
  const { outputFiles } = await esbuild.build({
    stdin: {
      contents: `export * from ${src('trackChanges.js')}; export * from ${src('comments.js')}; export * as Y from 'yjs'; export { EditorState } from '@codemirror/state';`,
      resolveDir: path.join(__dirname, '..'),
    },
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{ name: 'fakes', setup(b) {
      b.onResolve({ filter: /./ }, (a) => (FAKES[a.path] ? { path: a.path, namespace: 'fake' } : null));
      b.onLoad({ filter: /./, namespace: 'fake' }, (a) => ({ contents: FAKES[a.path] }));
    } }],
  });
  globalThis.document = { documentElement: { style: {} } };
  client = await import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
  return client;
}

// Ein Bearbeiter: eigenes Y.Doc; sync() gleicht zwei ab.
async function peer(text) {
  const { Y } = await load();
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('content');
  if (text) ytext.insert(0, text);
  const um = new Y.UndoManager([ytext, ydoc.getMap('review')]);
  return { ydoc, ytext, undoManager: um };
}
async function sync(a, b) {
  const { Y } = await load();
  Y.applyUpdate(b.ydoc, Y.encodeStateAsUpdate(a.ydoc));
  Y.applyUpdate(a.ydoc, Y.encodeStateAsUpdate(b.ydoc));
}

// Tippen im Vorschlagsmodus: wie CodeMirror + ySync, danach record() aus trackChanges.
async function suggest(s, user, from, to, insert) {
  const c = await load();
  globalThis.__session = s;
  globalThis.__me = user;
  c.setReviewingMode(true);
  const start = c.EditorState.create({ doc: s.ytext.toString() });
  const tr = start.update({ changes: { from, to, insert } });
  const plugin = c.trackChanges('a.tex').create({ state: start, dispatch() {} });
  s.ydoc.transact(() => {
    if (to > from) s.ytext.delete(from, to - from);
    if (insert) s.ytext.insert(from, insert);
  });
  plugin.update({ docChanged: true, changes: tr.changes, startState: start, transactions: [], view: { state: tr.state } });
  plugin.destroy();
  c.setReviewingMode(false);
}

const alice = { id: 'a', name: 'alice' };
const bob = { id: 'b', name: 'bob' };

test('Einfügung ablehnen: nur der Text des Vorschlagenden geht, fremder bleibt', async () => {
  const c = await load();
  const a = await peer('Start  Ende');
  await suggest(a, alice, 6, 6, 'eins zwei');
  const b = await peer();
  await sync(a, b);
  b.ytext.insert(10, ' BOB'); // mitten in den Vorschlag
  await sync(a, b);
  globalThis.__session = b; // der andere Bearbeiter lehnt ab
  c.rejectChange('a.tex', c.listChanges('a.tex')[0].id);
  await sync(a, b);
  assert.equal(a.ytext.toString(), 'Start  BOB Ende');
  assert.equal(c.listChanges('a.tex').length, 0);
});

test('alte Marke ohne c/assoc -1: ablehnen und annehmen gehen weiter', async () => {
  const c = await load();
  const s = await peer('ab NEU cd');
  const rel = (i, assoc = 0) => c.Y.relativePositionToJSON(c.Y.createRelativePositionFromTypeIndex(s.ytext, i, assoc));
  s.ydoc.getMap('review').set('ins', { type: 'insert', f: rel(3), t: rel(6, -1), user: alice });
  s.ydoc.getMap('review').set('del', { type: 'delete', f: rel(7), text: 'alt ', user: alice });
  globalThis.__session = s;
  c.rejectChange('a.tex', 'ins');
  c.rejectChange('a.tex', 'del');
  assert.equal(s.ytext.toString(), 'ab  alt cd');
});

test('Löschung am Dateiende ablehnen: Text steht vor später Angehängtem; annehmen lässt ihn weg', async () => {
  const c = await load();
  for (const reject of [true, false]) {
    const a = await peer('Teil eins. ENDE');
    await suggest(a, alice, 11, 15, '');
    const b = await peer();
    await sync(a, b);
    b.ytext.insert(b.ytext.length, 'Spaeter angehaengt.');
    globalThis.__session = b;
    c[reject ? 'rejectChange' : 'acceptChange']('a.tex', c.listChanges('a.tex')[0].id);
    assert.equal(b.ytext.toString(), reject ? 'Teil eins. ENDESpaeter angehaengt.' : 'Teil eins. Spaeter angehaengt.');
  }
});

test('zwei Löschungen an derselben Stelle: beide Reihenfolgen stellen den Text richtig her', async () => {
  const c = await load();
  for (const order of [[0, 1], [1, 0]]) {
    const a = await peer('abc');
    await suggest(a, alice, 1, 2, '');
    await new Promise((r) => setTimeout(r, 5));
    await suggest(a, bob, 1, 2, '');
    globalThis.__session = a;
    const ids = c.listChanges('a.tex').sort((x, y) => x.at - y.at).map((x) => x.id);
    for (const i of order) c.rejectChange('a.tex', ids[i]);
    assert.equal(a.ytext.toString(), 'abc');
  }
});

// Kommentar-Vorschlag: während der Server antwortet, tippt jemand.
async function commentSetup(duringClaim) {
  const c = await load();
  const s = await peer('x alt y');
  globalThis.__session = s;
  const comment = { id: 'k', from: 2, to: 5, anchorText: 'alt', suggestion: { oldText: 'alt', newText: 'neu' } };
  const log = [];
  globalThis.__api = {
    getComments: async () => ({ comments: { 'a.tex': [comment] } }),
    claimComment: async (p, id, release) => {
      log.push(release ? 'release' : 'claim');
      if (!release) duringClaim(s);
    },
    deleteComment: async () => log.push('delete'),
  };
  const m = c.createCommentsManager();
  await m.loadAll();
  m.getForFile('a.tex');
  return { m, s, log };
}

test('Kommentar-Vorschlag: Stelle nach dem Warten neu bestimmt, auch bei Dateiwechsel', async () => {
  const other = await peer('andere Datei');
  const { m, s, log } = await commentSetup((s) => {
    s.ytext.insert(0, 'oben ');
    globalThis.__session = s;
  });
  await m.acceptSuggestion('a.tex', 'k');
  assert.equal(s.ytext.toString(), 'oben x neu y');
  assert.equal(other.ytext.toString(), 'andere Datei');
  assert.deepEqual(log, ['claim', 'delete']);
});

test('Kommentar-Vorschlag: Löschen scheitert -> zweites Annehmen fügt nicht doppelt ein', async () => {
  const { m, s } = await commentSetup(() => {});
  m.getForFile('a.tex')[0].suggestion.newText = 'alt neu'; // reine Ergänzung: oldText passt danach weiter
  const del = globalThis.__api.deleteComment;
  globalThis.__api.deleteComment = async () => { throw new Error('getrennt'); };
  await assert.rejects(m.acceptSuggestion('a.tex', 'k'), /getrennt/);
  globalThis.__api.deleteComment = del;
  // Stelle wieder verankern, wie nach einem Neuladen
  s.ydoc.getMap('anchors').delete('k');
  await m.acceptSuggestion('a.tex', 'k');
  assert.equal(s.ytext.toString(), 'x alt neu y');
  assert.equal(m.getForFile('a.tex').length, 0);
});

test('Kommentar-Vorschlag: Stelle geändert -> Meldung, Kommentar bleibt, nichts geschrieben', async () => {
  const { m, s, log } = await commentSetup((s) => s.ytext.insert(3, '!'));
  await assert.rejects(m.acceptSuggestion('a.tex', 'k'), /inzwischen geändert/);
  assert.equal(s.ytext.toString(), 'x a!lt y');
  assert.deepEqual(log, ['claim', 'release']);
  assert.equal(m.getForFile('a.tex').length, 1);
});

test('Server: anderer Bearbeiter nimmt an/lehnt ab, Zuschlag nur einmal, Reviewer nicht', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const { admin, user, userId } = await adminAndUser(srv);
  const root = rootOf(srv, (await admin.call('POST', '/api/projects/create', { name: 'Vorschlag' })).body);
  await admin.call('POST', '/api/projects/open', { root });
  assert.equal((await admin.call('POST', '/api/share', { login: 'bob' })).status, 200);
  await user.call('POST', '/api/projects/open', { root });
  // Vorschlag eines anderen (wie ein MCP-Token des Eigentümers).
  const add = async () => {
    const { comment } = (await admin.call('POST', '/api/comments', { path: 'main.tex', from: 0, to: 1, anchorText: 'x', text: 't' })).body;
    const file = path.join(root, '.latex-ide-comments.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data['main.tex'].find((c) => c.id === comment.id).suggestion = { oldText: 'x', newText: 'y' };
    fs.writeFileSync(file, JSON.stringify(data));
    return comment.id;
  };
  const claim = (who, id, release) => who.call('POST', `/api/comments/${id}/claim`, { path: 'main.tex', release });
  const del = (who, id) => who.call('DELETE', `/api/comments/${id}?path=main.tex`);

  const id = await add();
  assert.equal((await claim(user, id)).status, 200);
  assert.equal((await claim(admin, id)).status, 409);
  assert.equal((await claim(user, id, true)).status, 200);
  assert.equal((await claim(admin, id)).status, 200);
  await claim(admin, id, true);
  assert.equal((await claim(user, id)).status, 200);
  assert.equal((await del(user, id)).body.ok, true); // annehmen/ablehnen durch den anderen Bearbeiter
  assert.equal((await claim(admin, id)).status, 409);

  const second = await add();
  await admin.call('POST', '/api/share/role', { userId, role: 'reviewer' });
  assert.equal((await claim(user, second)).status, 403);
  assert.equal((await del(user, second)).status, 403);
});
