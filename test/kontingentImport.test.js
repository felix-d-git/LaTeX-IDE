// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #253: every import path checks the quota, and the project owner is billed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const Y = require('yjs');
const syncProtocol = require('y-protocols/sync');
const encoding = require('lib0/encoding');
const decoding = require('lib0/decoding');
const { startServer, adminAndUser, rootOf } = require('./_server');

const KB = 1024;
let srv;
let admin;
let user;
let member; // eigenes Konto leer: belastet werden muss der Eigentümer
let root;
let projectId;

// fetchUrl ohne Netz: 700 KB BibTeX für URL-, DOI- und Zotero-Import.
test.before(async () => {
  srv = await startServer({}, {
    prepare: (dir) => fs.appendFileSync(path.join(dir, 'server', 'lib', 'fetchUrl.js'),
      "\nmodule.exports.fetchUrl = async (url) => ({ data: Buffer.from('@misc{a,note={' + 'x'.repeat(700 * 1024) + '}}'), finalUrl: url, headers: { 'total-results': '1' } });\n"),
  });
  ({ admin, user } = await adminAndUser(srv));
  ({ user: member } = await adminAndUser(srv, 'carol'));
  root = rootOf(srv, (await user.call('POST', '/api/projects/create', { name: 'Voll' })).body);
  fs.writeFileSync(path.join(root, 'gross.bin'), Buffer.alloc(700 * KB, 'a'));
  await admin.call('PUT', '/api/admin/limits', { limits: { userQuotaMb: 1 } });
  projectId = (await user.call('POST', '/api/projects/open', { root })).body.projectId;
  assert.strictEqual((await user.call('POST', '/api/share', { login: 'carol' })).status, 200);
  assert.strictEqual((await member.call('POST', '/api/projects/open', { root })).status, 200);
  assert.strictEqual((await user.call('POST', '/api/zotero', { libraryId: '1' })).status, 200);
  assert.strictEqual((await member.call('POST', '/api/zotero', { libraryId: '1' })).status, 200);
});
test.after(() => srv && srv.stop());

const files = () => fs.readdirSync(root).sort();
const b64 = (n) => Buffer.alloc(n, 'b').toString('base64');

test('jeder Importweg -> 413, auch wenn ein Mitglied (carol) ins fremde Projekt schreibt', async () => {
  const before = files();
  for (const [who, c] of [['Eigentümer', user], ['Mitglied', member]]) {
    for (const [url, body] of [
      ['/api/import/project-file', { project: projectId, path: 'gross.bin', dir: '', name: 'kopie.bin' }],
      ['/api/import/url', { url: 'https://example.test/a.bin', dir: '' }],
      ['/api/import/doi', { doi: '10.1000/x', dir: '' }],
      ['/api/import/zotero', { dir: '' }],
      ['/api/tree/upload', { dir: '', name: 'neu.bin', content: b64(700 * KB) }],
    ]) {
      const r = await c.call('POST', url, body);
      assert.strictEqual(r.status, 413, `${who} ${url}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.error, /Speicherkontingent/);
    }
  }
  assert.deepStrictEqual(files(), before);
});

test('MCP create_file -> über dem Kontingent abgelehnt, nichts angelegt', async () => {
  const { token } = (await member.call('POST', '/api/auth/mcp-token', { name: 't', allProjects: true, perms: ['read', 'create'] })).body;
  for (const args of [{ path: 'mcp.tex', content: 'y'.repeat(400 * KB) }, { path: 'mcp.bin', content: b64(400 * KB), encoding: 'base64' }]) {
    const res = await fetch(srv.base + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_file', arguments: { project: projectId, ...args } } }),
    });
    assert.match(await res.text(), /Speicherkontingent/);
    assert.ok(!fs.existsSync(path.join(root, args.path)), args.path);
  }
});

test('über dem Kontingent: verkleinern und löschen geht, getippter Text wird gespeichert und gemeldet', async () => {
  fs.writeFileSync(path.join(root, 'mehr.bin'), Buffer.alloc(700 * KB, 'a'));
  const shrink = await user.call('POST', '/api/tree/upload', { dir: '', name: 'mehr.bin', content: b64(10), overwrite: true });
  assert.strictEqual(shrink.status, 200, JSON.stringify(shrink.body));
  fs.writeFileSync(path.join(root, 'mehr.bin'), Buffer.alloc(700 * KB, 'a'));

  const cookie = Object.entries(user.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const events = new WebSocket(`${srv.base.replace('http', 'ws')}/ws`, { headers: { Cookie: cookie } });
  const hint = new Promise((r) => events.on('message', (d) => JSON.parse(d).type === 'quotaExceeded' && r(JSON.parse(d))));
  await new Promise((r) => events.on('open', r));

  const ydoc = new Y.Doc();
  const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/yjs/${encodeURIComponent(projectId)}/main.tex`, { headers: { Cookie: cookie } });
  ws.binaryType = 'arraybuffer';
  const send = (write) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    write(enc);
    ws.send(encoding.toUint8Array(enc));
  };
  await new Promise((resolve) => {
    ws.on('open', () => send((enc) => syncProtocol.writeSyncStep1(enc, ydoc)));
    ws.on('message', (data) => {
      const dec = decoding.createDecoder(new Uint8Array(data));
      if (decoding.readVarUint(dec) !== 0) return;
      const enc = encoding.createEncoder();
      if (syncProtocol.readSyncMessage(dec, enc, ydoc, 'server') === 1) resolve();
    });
  });
  ydoc.on('update', (u) => send((enc) => syncProtocol.writeUpdate(enc, u)));
  ydoc.getText('content').insert(0, 'TROTZDEM\n');
  const msg = await Promise.race([hint, new Promise((r) => setTimeout(() => r(null), 5000))]);
  assert.match(msg?.message || '', /Speicherkontingent/);
  assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /TROTZDEM/);
  ws.close();
  events.close();

  assert.strictEqual((await user.call('DELETE', '/api/tree?path=mehr.bin')).status, 200);
});
