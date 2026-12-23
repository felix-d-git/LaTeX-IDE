// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #255: the open (last used, only) project can be renamed, archived and trashed; typed text survives.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const Y = require('yjs');
const syncProtocol = require('y-protocols/sync');
const encoding = require('lib0/encoding');
const decoding = require('lib0/decoding');
const { STATE_DIR } = require('../server/lib/collab');
const { startServer, adminAndUser, rootOf } = require('./_server');

let srv;
test.before(async () => {
  srv = await startServer();
});
test.after(() => srv && srv.stop());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal y-websocket peer: syncs, then `type(text)` appends to the shared text.
function yClient(base, cookie, projectId, rel) {
  const ydoc = new Y.Doc();
  const ws = new WebSocket(`${base.replace('http', 'ws')}/yjs/${encodeURIComponent(projectId)}/${encodeURIComponent(rel)}`, { headers: { Cookie: cookie } });
  ws.binaryType = 'arraybuffer';
  const send = (enc) => ws.readyState === 1 && ws.send(encoding.toUint8Array(enc));
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  const synced = new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('open', () => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.writeSyncStep1(enc, ydoc);
      send(enc);
    });
    ws.on('message', (data) => {
      const dec = decoding.createDecoder(new Uint8Array(data));
      if (decoding.readVarUint(dec) !== 0) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      const t = syncProtocol.readSyncMessage(dec, enc, ydoc, 'server');
      if (encoding.length(enc) > 1) send(enc);
      if (t === 1) resolve();
    });
  });
  ydoc.on('update', (u, origin) => {
    if (origin === 'server') return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, u);
    send(enc);
  });
  const ytext = ydoc.getText('content');
  return { synced, closed, type: (s) => ytext.insert(ytext.length, s), ws };
}

test('einziges, offenes Projekt umbenennen, archivieren, löschen', async () => {
  const { user } = await adminAndUser(srv);
  const cookie = () => Object.entries(user.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  let root = rootOf(srv, (await user.call('POST', '/api/projects/create', { name: 'Einzig' })).body);
  const usersDir = path.dirname(root);
  const openAndType = async (text) => {
    const { body } = await user.call('POST', '/api/projects/open', { root });
    const peer = yClient(srv.base, cookie(), body.projectId, 'main.tex');
    await peer.synced;
    peer.type(`\n${text}`);
    await sleep(50); // beim Server, Speichern noch ausstehend
    return peer;
  };
  const main = (dir) => fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');

  // Speichern scheitert -> nichts wird verschoben
  let peer = await openAndType('UNGESPEICHERT');
  const block = path.join(root, STATE_DIR, 'main.tex.ystate.tex.tmp');
  fs.mkdirSync(block, { recursive: true });
  const failed = await user.call('POST', '/api/projects/trash', { name: 'Einzig' });
  assert.strictEqual(failed.status, 400);
  assert.match(failed.body.error, /nicht gespeichert/);
  assert.ok(fs.existsSync(root));
  fs.rmdirSync(block);

  assert.strictEqual((await user.call('POST', '/api/projects/rename', { oldName: 'Einzig', newName: 'Neu' })).status, 200);
  assert.strictEqual(await peer.closed, 4410);
  root = path.join(usersDir, 'Neu');
  assert.match(main(root), /UNGESPEICHERT/);

  peer = await openAndType('VOR-ARCHIV');
  assert.strictEqual((await user.call('POST', '/api/projects/archive', { name: 'Neu' })).status, 200);
  assert.strictEqual(await peer.closed, 4410);
  assert.match(main(path.join(usersDir, '.archive', 'Neu')), /VOR-ARCHIV/);

  assert.strictEqual((await user.call('POST', '/api/projects/unarchive', { name: 'Neu' })).status, 200);
  peer = await openAndType('VOR-LOESCHEN');
  assert.strictEqual((await user.call('POST', '/api/projects/trash', { name: 'Neu' })).status, 200);
  assert.strictEqual(await peer.closed, 4410);
  assert.match(main(path.join(usersDir, '.trash', 'Neu')), /VOR-LOESCHEN/);
  assert.ok(!fs.existsSync(root));
});
