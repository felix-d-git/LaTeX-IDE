// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #289: Rollenänderung/Entfernung erreicht nur die Betroffenen; der Client verwirft nichts still.
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { startServer, adminAndUser, client, rootOf } = require('./_server');
const { loadCollab } = require('./_collabClient');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('/ws: roleChanged und projectGone gehen nur an die Verbindungen des Betroffenen', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const { admin, user, userId } = await adminAndUser(srv, 'bob');
  const { token } = (await admin.call('POST', '/api/admin/invites')).body;
  const carol = client(srv.base);
  await carol.call('GET', '/api/auth/me');
  await carol.call('POST', '/api/auth/register', { token, username: 'carol', email: 'carol@example.test', password: 'geheim-passwort-123' });
  await carol.login('carol', 'geheim-passwort-123');
  const root = rootOf(srv, (await admin.call('POST', '/api/projects/create', { name: 'Rollen' })).body);
  await admin.call('POST', '/api/projects/open', { root });
  for (const login of ['bob', 'carol']) assert.strictEqual((await admin.call('POST', '/api/share', { login })).status, 200);
  const projectId = (await user.call('POST', '/api/projects/open', { root })).body.projectId;

  const listen = async (c) => {
    const ws = new WebSocket(srv.base.replace('http', 'ws') + '/ws', { headers: { Cookie: Object.entries(c.jar).map(([k, v]) => `${k}=${v}`).join('; ') } });
    const got = [];
    ws.on('message', (d) => got.push(JSON.parse(d)));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'subscribe', projectId }));
    t.after(() => ws.close());
    return got;
  };
  const [a, b, c] = [await listen(admin), await listen(user), await listen(carol)];
  await sleep(300);
  const only = (list) => list.filter((m) => m.type === 'roleChanged' || m.type === 'projectGone');

  await admin.call('POST', '/api/share/role', { userId, role: 'reviewer' });
  await sleep(300);
  assert.deepStrictEqual(only(b), [{ type: 'roleChanged', role: 'reviewer', projectId }]);
  await admin.call('POST', '/api/share', { login: 'bob', role: 'editor' });
  await sleep(300);
  assert.deepStrictEqual(only(b).at(-1), { type: 'roleChanged', role: 'editor', projectId });
  await admin.call('DELETE', `/api/share/${userId}`);
  await sleep(300);
  assert.strictEqual(only(b).at(-1).type, 'projectGone');
  assert.deepStrictEqual([only(a), only(c)], [[], []]);
});

test('Client: 4403 bietet den abgewiesenen Text an', async () => {
  const c = await loadCollab();
  const s = await c.open('main.tex');
  s.ytext.insert(0, 'ABGEWIESEN');
  s.provider.close(4403, 'read only');
  assert.strictEqual(c.offered.length, 1);
  assert.match(c.offered[0].text, /ABGEWIESEN/);
});

test('Client: entzogener Zugriff meldet sich, kein Wiederverbinden', async () => {
  const c = await loadCollab();
  let revoked = 0;
  c.mod.configureCollab({ onRevoked: () => revoked++ });
  const s = await c.open('main.tex');
  s.ytext.insert(0, 'UNGESICHERT');
  assert.strictEqual(s.provider.shouldReconnect({ code: 1008, reason: 'access revoked' }), false);
  assert.strictEqual(s.provider.shouldReconnect({ code: 1008, reason: 'session changed' }), true);
  s.provider.close(1008, 'access revoked');
  assert.strictEqual(revoked, 1);
  assert.deepStrictEqual(c.mod.unsavedTexts().map((x) => x.text), ['UNGESICHERT']);
});

test('Client: Projekt umgezogen (4410) bietet nur offline Getipptes an, aus allen Dateien', async () => {
  const c = await loadCollab();
  c.mod.configureCollab({ onProjectGone: () => c.mod.closeAllSessions() });
  const [a, b, saved] = [await c.open('a.tex'), await c.open('b.tex'), await c.open('c.tex')];
  saved.ytext.insert(0, 'ONLINE');
  a.provider.synced = b.provider.synced = false;
  a.ytext.insert(0, 'OFFLINE-A');
  b.ytext.insert(0, 'OFFLINE-B');
  saved.provider.close(4410, 'project moved');
  assert.deepStrictEqual(c.offered.map((o) => o.text), ['OFFLINE-A', 'OFFLINE-B']);
});
