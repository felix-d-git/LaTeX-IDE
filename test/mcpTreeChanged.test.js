// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #259: a file created via MCP shows up in open trees (the file watcher reports it).
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { startServer, client, ADMIN_PASSWORD } = require('./_server');

test('MCP create_file führt zu treeChanged', async () => {
  const srv = await startServer();
  try {
    const admin = client(srv.base);
    await admin.login('admin', ADMIN_PASSWORD);
    const { projectId } = (await admin.call('POST', '/api/projects/create', { name: 'baum' })).body;
    const { token } = (await admin.call('POST', '/api/auth/mcp-token', { name: 't', allProjects: true, perms: ['read', 'edit', 'create'] })).body;
    const Cookie = Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws`, { headers: { Cookie } });
    const seen = [];
    ws.on('message', (m) => seen.push(JSON.parse(m).type));
    await new Promise((r, j) => ws.on('open', r).on('error', j));
    ws.send(JSON.stringify({ type: 'subscribe', projectId }));
    await new Promise((r) => setTimeout(r, 1500));
    seen.length = 0;
    const r = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_file', arguments: { project: projectId, path: 'neu.tex', content: 'x' } } }),
    });
    assert.strictEqual(r.status, 200, await r.clone().text());
    await new Promise((r2) => setTimeout(r2, 2000));
    assert.ok(seen.includes('treeChanged'), `gesehen: ${seen} / ${await r.text()}`);
    ws.close();
  } finally {
    await srv.stop();
  }
});
