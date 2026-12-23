// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Routen ohne eigenen Test (#282): Rechte als Tabelle, je Route der Erfolgsfall. Keine Aufrufe ins Internet.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { startServer, client, adminAndUser, rootOf, ADMIN_PASSWORD } = require('./_server');

const PW = 'geheim-passwort-123';
let srv, stubDir, admin, bob, rita, eve, pid, root, inP;
const ids = {};

async function addUser(name) {
  const { token } = (await admin.call('POST', '/api/admin/invites')).body;
  const c = client(srv.base);
  await c.call('GET', '/api/auth/me');
  assert.strictEqual((await c.call('POST', '/api/auth/register', { token, username: name, email: `${name}@example.test`, password: PW })).status, 200);
  ids[name] = (await c.login(name, PW)).id;
  return c;
}
const ok = async (p) => {
  const r = await p;
  assert.strictEqual(r.status, 200, r.text);
  return r.body;
};
// Aufruf im Fenster des Projekts von bob.
const at = (c, method, url, body) => c.call(method, url, body, inP);

test.before(async () => {
  // GitHub-Abfrage der Desktop-Pakete im Server ersetzen (einziger Weg nach draußen in diesen Tests).
  stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-stub-'));
  const stub = path.join(stubDir, 'stub.js');
  fs.writeFileSync(stub, `const real = globalThis.fetch;
globalThis.fetch = (url, o) => String(url).startsWith('https://api.github.com/')
  ? Promise.resolve(Response.json({ assets: [{ name: 'LatexIDE-Setup.exe', url: 'x' }] }))
  : real(url, o);`);
  srv = await startServer({ NODE_OPTIONS: `--require "${stub.replace(/\\/g, '/')}"` });
  let u;
  ({ admin, user: bob, userId: u } = await adminAndUser(srv));
  ids.bob = u;
  rita = await addUser('rita');
  eve = await addUser('eve');
  const p = await ok(bob.call('POST', '/api/projects/create', { name: 'P' }));
  pid = p.projectId;
  root = rootOf(srv, p);
  inP = { 'X-Project-Id': pid };
  await ok(at(bob, 'POST', '/api/share', { login: 'rita', role: 'reviewer' }));
});
test.after(async () => {
  if (srv) await srv.stop();
  fs.rmSync(stubDir, { recursive: true, force: true });
});

test('Rechte: nicht angemeldet, fremdes Projekt, Nur-Reviewer, Nicht-Admin', async () => {
  // [Methode, Pfad, Body, Reviewer darf?]
  const projekt = [
    ['DELETE', '/api/share/link/editor', undefined, false],
    ['GET', '/api/import/projects', undefined, true],
    ['POST', '/api/import/project-file', { project: 'x', path: 'main.tex' }, false],
    ['POST', '/api/import/url', { url: 'http://127.0.0.1/' }, false],
    ['POST', '/api/import/doi', { doi: '10.1000/x' }, false],
    ['POST', '/api/import/zotero', {}, false],
    ['POST', '/api/file/convert-utf8', { path: 'main.tex' }, false],
    ['POST', '/api/history/restore', { id: 'x', file: 'main.tex' }, false],
    ['POST', '/api/history/trash/restore', { id: 'x' }, false],
    ['POST', '/api/compile/clear-cache', {}, false],
    ['GET', '/api/search?q=a', undefined, true],
    ['POST', '/api/comments/x/replies', { path: 'main.tex', text: 't' }, true],
    ['PATCH', '/api/comments/x/replies/y', { path: 'main.tex', text: 't' }, true],
    ['DELETE', '/api/comments/x/replies/y?path=main.tex', undefined, true],
  ];
  const konto = [
    ['POST', '/api/auth/delete-account', { password: PW }],
    ['GET', '/api/auth/desktop-tokens'],
    ['DELETE', '/api/auth/desktop-tokens/x'],
    ['PATCH', '/api/auth/mcp-tokens/x', {}],
    ['DELETE', '/api/auth/mcp-tokens/x'],
    ['POST', '/api/projects/copy', { name: 'P', newName: 'Q' }],
    ['POST', '/api/projects/unarchive', { name: 'P' }],
    ['GET', '/api/import/files?project=x'],
    ['POST', '/api/mcp-client/servers/x/refresh', {}],
    ['GET', '/api/desktop/release'],
    ['GET', '/api/desktop/download/windows'],
  ];
  const anon = client(srv.base);
  await anon.call('GET', '/api/auth/me'); // CSRF-Cookie
  for (const [m, url, body] of [...projekt, ...konto]) {
    assert.strictEqual((await at(anon, m, url, body)).status, 401, `nicht angemeldet: ${m} ${url}`);
  }
  for (const [m, url, body, reviewer] of projekt) {
    assert.strictEqual((await at(eve, m, url, body)).status, 403, `fremdes Projekt: ${m} ${url}`);
    if (!reviewer) assert.strictEqual((await at(rita, m, url, body)).status, 403, `Reviewer: ${m} ${url}`);
  }
  for (const [m, url] of [['GET', '/api/admin/users'], ['DELETE', `/api/admin/users/${ids.rita}`], ['GET', '/api/admin/audit']]) {
    assert.strictEqual((await bob.call(m, url)).status, 403, `Nicht-Admin: ${m} ${url}`);
  }
});

test('Token widerrufen: nur die eigenen, danach ungültig', async () => {
  const { token } = await ok(bob.call('POST', '/api/auth/desktop-token', { label: 'Laptop' }));
  const me = async () => (await fetch(srv.base + '/api/projects/list', { headers: { Authorization: 'Bearer ' + token } })).status;
  const [t] = (await ok(bob.call('GET', '/api/auth/desktop-tokens'))).tokens;
  assert.strictEqual(t.label, 'Laptop');
  assert.ok(!JSON.stringify(t).includes(token));
  await ok(eve.call('DELETE', `/api/auth/desktop-tokens/${t.id}`));
  assert.strictEqual(await me(), 200, 'fremdes Konto widerruft nichts');
  await ok(bob.call('DELETE', `/api/auth/desktop-tokens/${t.id}`));
  assert.strictEqual(await me(), 401);

  const mcp = (await ok(bob.call('POST', '/api/auth/mcp-token', { name: 'KI', perms: ['read'], allProjects: true }))).token;
  const rpc = async () => (await fetch(srv.base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + mcp, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status;
  const list = async () => (await ok(bob.call('GET', '/api/auth/mcp-tokens'))).tokens;
  const [m] = await list();
  assert.strictEqual((await eve.call('PATCH', `/api/auth/mcp-tokens/${m.id}`, { name: 'x', perms: ['read'] })).status, 404);
  await ok(bob.call('PATCH', `/api/auth/mcp-tokens/${m.id}`, { name: 'Neu', perms: ['read', 'comment'] }));
  assert.strictEqual((await list())[0].name, 'Neu');
  await ok(eve.call('DELETE', `/api/auth/mcp-tokens/${m.id}`));
  assert.strictEqual(await rpc(), 200);
  await ok(bob.call('DELETE', `/api/auth/mcp-tokens/${m.id}`));
  assert.strictEqual(await rpc(), 401);
});

test('Freigabelink löschen: danach kein Beitritt mehr', async () => {
  const { token } = (await ok(at(bob, 'POST', '/api/share/link', { role: 'editor' }))).newLink;
  const after = await ok(at(bob, 'DELETE', '/api/share/link/editor'));
  assert.ok(!after.links.editor);
  assert.strictEqual((await eve.call('POST', '/api/share/join', { token })).status, 404);
});

test('UTF-8-Umwandlung und Verlauf wiederherstellen', async () => {
  const file = path.join(root, 'latin.tex');
  const latin1 = Buffer.from('Gr\xfc\xdfe', 'latin1');
  fs.writeFileSync(file, latin1);
  assert.strictEqual((await ok(at(bob, 'POST', '/api/file/convert-utf8', { path: 'latin.tex' }))).converted, true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'Grüße');
  assert.strictEqual((await ok(at(bob, 'POST', '/api/file/convert-utf8', { path: 'latin.tex' }))).converted, false);
  assert.strictEqual((await at(bob, 'POST', '/api/file/convert-utf8', { path: '../x.tex' })).status, 400);

  const before = (await ok(at(bob, 'GET', '/api/history'))).entries.find((e) => /UTF-8/.test(e.label));
  await ok(at(bob, 'POST', '/api/history/restore', { id: before.id, file: 'latin.tex' }));
  assert.deepStrictEqual(fs.readFileSync(file), latin1);
});

test('Projekt kopieren und aus dem Archiv holen: nur im eigenen Ordner', async () => {
  assert.strictEqual((await eve.call('POST', '/api/projects/copy', { name: 'P', newName: 'Klau' })).status, 400);
  const copy = await ok(bob.call('POST', '/api/projects/copy', { name: 'P', newName: 'Kopie' }));
  assert.ok(fs.existsSync(path.join(rootOf(srv, copy), 'main.tex')));
  await ok(bob.call('POST', '/api/projects/archive', { name: 'Kopie' }));
  assert.ok(!fs.existsSync(rootOf(srv, copy)));
  assert.strictEqual((await eve.call('POST', '/api/projects/unarchive', { name: 'Kopie' })).status, 400);
  const back = await ok(bob.call('POST', '/api/projects/unarchive', { name: 'Kopie' }));
  assert.ok(fs.existsSync(path.join(rootOf(srv, back), 'main.tex')));
});

test('Import: aus eigenem Projekt ja, aus fremdem nein, keine internen oder ungültigen Ziele', async () => {
  const q = await ok(bob.call('POST', '/api/projects/create', { name: 'Quelle' }));
  fs.writeFileSync(path.join(rootOf(srv, q), 'abb.txt'), 'BILD');
  const { projects } = await ok(at(bob, 'GET', '/api/import/projects'));
  assert.ok(projects.some((p) => p.id === q.projectId) && !projects.some((p) => p.id === pid));
  assert.ok((await ok(bob.call('GET', `/api/import/files?project=${encodeURIComponent(q.projectId)}`))).files.includes('abb.txt'));
  await ok(at(bob, 'POST', '/api/import/project-file', { project: q.projectId, path: 'abb.txt' }));
  assert.strictEqual(fs.readFileSync(path.join(root, 'abb.txt'), 'utf8'), 'BILD');

  assert.strictEqual((await eve.call('GET', `/api/import/files?project=${encodeURIComponent(q.projectId)}`)).status, 404);
  const fremd = await ok(admin.call('POST', '/api/projects/create', { name: 'Fremd' }));
  assert.strictEqual((await at(bob, 'POST', '/api/import/project-file', { project: fremd.projectId, path: 'main.tex' })).status, 404);

  // Erfolgsfall von url/doi/zotero ginge ins Netz; der SSRF-Schutz hat keinen Testweg -> Ablehnung.
  for (const url of [`${srv.base}/healthz`, 'http://localhost/x', 'file:///etc/passwd', 'kein url']) {
    assert.strictEqual((await at(bob, 'POST', '/api/import/url', { url })).status, 400, url);
  }
  assert.strictEqual((await at(bob, 'POST', '/api/import/doi', { doi: 'http://127.0.0.1/' })).status, 400);
  assert.match((await at(bob, 'POST', '/api/import/zotero', {})).body.error, /Zotero-Zugang/);
});

test('Antworten zu Kommentaren: anlegen, ändern, löschen nur eigene (oder Eigentümer)', async () => {
  const c = (await ok(at(bob, 'POST', '/api/comments', { path: 'main.tex', from: 0, to: 4, anchorText: 'docu', text: 'Frage' }))).comment;
  const url = `/api/comments/${c.id}/replies`;
  const mine = (await ok(at(rita, 'POST', url, { path: 'main.tex', text: 'von rita' }))).comment.replies.at(-1);
  const bobs = (await ok(at(bob, 'POST', url, { path: 'main.tex', text: 'von bob' }))).comment.replies.at(-1);
  await ok(at(rita, 'PATCH', `${url}/${mine.id}`, { path: 'main.tex', text: 'geändert' }));
  assert.strictEqual((await at(rita, 'PATCH', `${url}/${bobs.id}`, { path: 'main.tex', text: 'x' })).status, 403);
  assert.strictEqual((await at(rita, 'DELETE', `${url}/${bobs.id}?path=main.tex`)).status, 403);
  await ok(at(bob, 'DELETE', `${url}/${mine.id}?path=main.tex`));
});

test('Suche und Build-Cache leeren', async () => {
  const { results } = await ok(at(rita, 'GET', '/api/search?q=documentclass'));
  assert.match(JSON.stringify(results), /main\.tex/);
  const own = path.join(root, '.latex-ide-out', `u-${ids.bob}`);
  const other = path.join(root, '.latex-ide-out', `u-${ids.rita}`);
  for (const d of [own, other]) fs.mkdirSync(d, { recursive: true });
  await ok(at(bob, 'POST', '/api/compile/clear-cache', {}));
  assert.ok(!fs.existsSync(own) && fs.existsSync(other), 'nur der eigene Ausgabeordner');
});

test('MCP-Server neu laden: nur der eigene, nicht erreichbar wird als Status gemeldet', async () => {
  const config = JSON.stringify({ mcpServers: { z: { url: 'https://mcp.invalid/mcp' } } });
  const [s] = (await ok(bob.call('POST', '/api/mcp-client/import', { config }))).added;
  assert.strictEqual((await eve.call('POST', `/api/mcp-client/servers/${s.id}/refresh`, {})).status, 404);
  assert.match((await ok(bob.call('POST', `/api/mcp-client/servers/${s.id}/refresh`, {}))).server.status, /^Fehler/);
});

test('Desktop-Pakete: Verfügbarkeit und Download mit eingebauter Server-Adresse', async () => {
  const rel = await ok(bob.call('GET', '/api/desktop/release'));
  assert.deepStrictEqual([rel.windows, rel.macos], [true, false]);
  const dir = path.join(srv.dataDir, 'desktop', rel.version); // bereits geladenes Paket
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'LatexIDE-Setup.exe'), 'MZ');
  const r = await bob.call('GET', '/api/desktop/download/windows');
  assert.strictEqual(r.status, 200);
  assert.ok(r.text.startsWith(`MZLATEXIDE-SERVER-URL=${srv.base}`));
  assert.strictEqual((await bob.call('GET', '/api/desktop/download/amiga')).status, 502);
});

test('Abmelden und Konto löschen', async () => {
  const zweit = client(srv.base);
  await zweit.login('eve', PW);
  await ok(zweit.call('POST', '/api/auth/logout'));
  assert.strictEqual((await zweit.call('GET', '/api/auth/me')).status, 401);
  assert.strictEqual((await eve.call('GET', '/api/auth/me')).status, 200, 'andere Sitzung bleibt');

  const p = await ok(eve.call('POST', '/api/projects/create', { name: 'Weg' }));
  assert.strictEqual((await eve.call('POST', '/api/auth/delete-account', { password: 'falsch' })).status, 400);
  assert.ok(fs.existsSync(rootOf(srv, p)));
  assert.strictEqual((await admin.call('POST', '/api/auth/delete-account', { password: ADMIN_PASSWORD })).status, 400);
  await ok(eve.call('POST', '/api/auth/delete-account', { password: PW }));
  assert.ok(!fs.existsSync(path.join(srv.dataDir, 'projects', 'users', ids.eve)));
  assert.strictEqual((await eve.call('GET', '/api/auth/me')).status, 401);
  await assert.rejects(client(srv.base).login('eve', PW));
  assert.ok(fs.existsSync(root), 'fremde Projekte bleiben');
});

test('Bestätigungsmail erneut senden: nur an Unbestätigte, Antwort verrät nichts', async () => {
  const mails = [];
  const smtp = net.createServer((s) => {
    let data = false;
    s.on('error', () => {});
    s.write('220 test\r\n');
    s.on('data', (d) => {
      for (const line of String(d).split('\r\n').slice(0, -1)) {
        if (data) {
          if (line === '.') (data = false), s.write('250 ok\r\n');
        } else if (/^DATA/i.test(line)) (data = true), s.write('354 go\r\n');
        else {
          if (/^RCPT/i.test(line)) mails.push(line);
          s.write(/^QUIT/i.test(line) ? '221 bye\r\n' : '250 ok\r\n');
        }
      }
    });
  });
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
  const mail = await startServer({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_FROM: 'ide@example.test', SMTP_ALLOW_PLAIN: 'true', SMTP_USER: undefined, SMTP_PASS: undefined });
  const count = async (n) => {
    for (let i = 0; i < 50 && mails.length < n; i++) await new Promise((r) => setTimeout(r, 100));
    return mails.length;
  };
  try {
    const a = client(mail.base);
    await a.login('admin', ADMIN_PASSWORD);
    const { token } = (await a.call('POST', '/api/admin/invites')).body;
    const c = client(mail.base);
    await c.call('GET', '/api/auth/me');
    await ok(c.call('POST', '/api/auth/register', { token, username: 'neu', email: 'neu@example.test', password: PW }));
    assert.strictEqual(await count(1), 1);
    const unknown = await ok(c.call('POST', '/api/auth/resend-verification', { login: 'niemand' }));
    const known = await ok(c.call('POST', '/api/auth/resend-verification', { login: 'neu' }));
    assert.deepStrictEqual(known, unknown);
    assert.strictEqual(await count(2), 2);
    assert.match(mails[1], /neu@example\.test/);
  } finally {
    await mail.stop();
    smtp.close();
  }
});
