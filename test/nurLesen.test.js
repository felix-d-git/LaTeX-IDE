// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Rolle „Nur lesen“ (#271): ansehen, kompilieren, PDF laden; jeder Schreibweg ist auf dem Server zu.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const Y = require('yjs');
const syncProtocol = require('y-protocols/sync');
const encoding = require('lib0/encoding');
const { startServer, adminAndUser, rootOf } = require('./_server');
const { capPerms } = require('../server/lib/mcp');

let srv, admin, user, userId, root, pid, inP, commentId;
test.before(async () => {
  srv = await startServer();
  ({ admin, user, userId } = await adminAndUser(srv, 'leser'));
  const p = (await admin.call('POST', '/api/projects/create', { name: 'P' })).body;
  root = rootOf(srv, p);
  pid = p.projectId;
  inP = { 'X-Project-Id': pid };
  commentId = (await admin.call('POST', '/api/comments', { path: 'main.tex', from: 0, to: 1, text: 'Hinweis' }, inP)).body.comment.id;
  assert.strictEqual((await admin.call('POST', '/api/share', { login: 'leser', role: 'viewer' }, inP)).status, 200);
});
test.after(() => srv && srv.stop());

const at = (method, url, body) => user.call(method, url, body, inP);
const state = () => fs.readdirSync(root, { recursive: true }).filter((f) => !/^\.(history|trash)/.test(f)).sort().join() + fs.readFileSync(path.join(root, 'main.tex'), 'utf8');

test('Lesen geht', async () => {
  assert.strictEqual((await at('GET', '/api/share')).body.myRole, 'viewer');
  for (const url of ['/api/tree', '/api/file?path=main.tex', '/api/comments', '/api/history', '/api/download/zip', '/api/pdf/status']) {
    assert.strictEqual((await at('GET', url)).status, 200, url);
  }
  assert.notStrictEqual((await at('POST', '/api/compile', { mainFile: 'main.tex' })).status, 403);
});

test('jeder HTTP-Schreibweg antwortet 403 und ändert nichts', async () => {
  const before = state();
  const writes = [
    ['POST', '/api/tree/folder', { path: 'neu' }],
    ['POST', '/api/tree/file', { path: 'neu.tex' }],
    ['POST', '/api/tree/rename', { path: 'main.tex', newName: 'x.tex' }],
    ['POST', '/api/tree/move', { path: 'main.tex', to: 'x' }],
    ['DELETE', '/api/tree?path=main.tex'],
    ['POST', '/api/tree/upload', { dir: '', files: [] }],
    ['POST', '/api/main-file', { path: 'main.tex' }],
    ['POST', '/api/settings', { engine: 'xelatex' }],
    ['POST', '/api/file/convert-utf8', { path: 'main.tex' }],
    ['POST', '/api/import/project-file', { project: 'x', path: 'main.tex' }],
    ['POST', '/api/import/url', { url: 'http://127.0.0.1/' }],
    ['POST', '/api/import/doi', { doi: '10.1000/x' }],
    ['POST', '/api/import/zotero', {}],
    ['POST', '/api/history/label', { id: 'x', name: 'y' }],
    ['POST', '/api/history/restore', { id: 'x', file: 'main.tex' }],
    ['POST', '/api/history/trash/restore', { id: 'x' }],
    ['DELETE', '/api/history/trash'],
    ['POST', '/api/compile/clear-cache', {}],
    ['PUT', '/api/collab/raw?path=main.tex', {}],
    ['DELETE', '/api/collab/raw?path=main.tex'],
    ['POST', '/api/comments', { path: 'main.tex', from: 0, to: 1, text: 'x' }],
    ['POST', '/api/Comments/', { path: 'main.tex', from: 0, to: 1, text: 'x' }],
    ['PATCH', `/api/comments/${commentId}`, { path: 'main.tex', text: 'x' }],
    ['POST', `/api/comments/${commentId}/replies`, { path: 'main.tex', text: 'x' }],
    ['PATCH', `/api/comments/${commentId}/replies/y`, { path: 'main.tex', text: 'x' }],
    ['DELETE', `/api/comments/${commentId}/replies/y?path=main.tex`],
    ['POST', `/api/comments/${commentId}/claim`, { path: 'main.tex' }],
    ['DELETE', `/api/comments/${commentId}?path=main.tex`],
    ['POST', '/api/ai/snapshot', { label: 'x' }],
    ['POST', '/api/share', { login: 'admin', role: 'editor' }],
    ['POST', '/api/share/role', { userId, role: 'editor' }],
    ['POST', '/api/share/link', { role: 'editor' }],
    ['DELETE', '/api/share/link/viewer'],
  ];
  for (const [m, url, body] of writes) assert.strictEqual((await at(m, url, body)).status, 403, `${m} ${url}`);
  assert.strictEqual(state(), before);
  const all = (await at('GET', '/api/comments')).body.comments;
  assert.match(JSON.stringify(all), /Hinweis/);
});

test('KI-Chat und MCP-Token: nur lesen', async () => {
  const chat = (await at('POST', '/api/ai/tools', { mode: 'agent', allowCompile: true })).body;
  assert.strictEqual(chat.mode, 'ask');
  assert.ok(chat.tools.some((t) => t.name === 'read_file'));
  assert.ok(!chat.tools.some((t) => /edit|create|delete|move|comment|suggest/.test(t.name)));
  const all = ['read', 'comment', 'edit', 'create', 'delete', 'move', 'compile'];
  const { token } = (await user.call('POST', '/api/auth/mcp-token', { name: 'KI', perms: all, allProjects: true })).body;
  const rpc = async (name, args) => {
    const r = await fetch(srv.base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { project: pid, ...args } } }) });
    return (await r.json()).result;
  };
  assert.ok(!(await rpc('read_file', { path: 'main.tex' })).isError);
  const before = state();
  for (const [name, args] of [['add_comment', { path: 'main.tex', quote: 'a', text: 'x' }], ['create_file', { path: 'n.tex', content: 'x' }], ['delete_file', { path: 'main.tex' }], ['edit_file', { path: 'main.tex', old_text: 'a', new_text: 'b' }]]) {
    const r = await rpc(name, args);
    assert.ok(r.isError && /Keine Berechtigung/.test(r.content[0].text), name);
  }
  assert.strictEqual(state(), before);
  assert.deepStrictEqual(capPerms('unbekannt', all), ['read'], 'unbekannte Rolle: nur lesen');
  assert.deepStrictEqual(capPerms('reviewer', all), ['read', 'comment']);
});

// Eigener kleiner Client: schickt eine Änderung und wartet auf den Schließcode.
async function wsWrite(change) {
  const cookie = Object.entries(user.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/yjs/${encodeURIComponent(pid)}/main.tex`, { headers: { Cookie: cookie } });
  const closed = new Promise((r) => ws.on('close', r));
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  const doc = new Y.Doc();
  change(doc);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(doc));
  ws.send(encoding.toUint8Array(enc));
  const code = await Promise.race([closed, new Promise((r) => setTimeout(r, 3000, 'offen').unref())]);
  ws.terminate();
  return code;
}

test('Live-Verbindung: weder Text noch Kommentar-Anker', async () => {
  const before = state();
  assert.strictEqual(await wsWrite((d) => d.getText('content').insert(0, 'EINGESCHMUGGELT')), 4403);
  assert.strictEqual(await wsWrite((d) => d.getMap('anchors').set(commentId, { from: 1, to: 2 })), 4403);
  await new Promise((r) => setTimeout(r, 800));
  assert.strictEqual(state(), before);
});

test('Einladungslink „Nur lesen“ und Rollenwechsel', async () => {
  const { token } = (await admin.call('POST', '/api/share/link', { role: 'viewer' }, inP)).body.newLink;
  await admin.call('DELETE', `/api/share/${userId}`, undefined, inP);
  assert.strictEqual((await user.call('POST', '/api/share/join', { token })).status, 200);
  assert.strictEqual((await at('GET', '/api/share')).body.myRole, 'viewer');
  assert.strictEqual((await admin.call('POST', '/api/share/role', { userId, role: 'reviewer' }, inP)).status, 200);
  assert.strictEqual((await at('POST', '/api/comments', { path: 'main.tex', from: 0, to: 1, text: 'jetzt ja' })).status, 200);
  assert.strictEqual((await admin.call('POST', '/api/share/role', { userId, role: 'viewer' }, inP)).status, 200);
  const own = (await at('GET', '/api/comments')).body.comments;
  const mine = Object.values(own).flat().find((c) => c.text === 'jetzt ja');
  assert.ok(mine);
  assert.strictEqual((await at('DELETE', `/api/comments/${mine.id}?path=main.tex`)).status, 403, 'auch eigene Kommentare nicht mehr');
  assert.strictEqual((await at('DELETE', `/api/share/${userId}`)).status, 200, 'verlassen geht immer');
});
