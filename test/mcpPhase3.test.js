// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// MCP-Client #126 Phase 3 (stdio nur Desktop), 4a (Remote nur https/SSRF ueber den Server), 4b (OAuth, state-Pruefung).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mc = require('../server/lib/mcpClient');
const oauth = require('../server/lib/mcpOauth');
const { create } = require('../desktop/lib/mcpStdio');
const { startServer, adminAndUser } = require('./_server');

const FAKE_STDIO = `
let buf = '';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const l = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.id === undefined) continue;
    const r = (result) => send({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') r({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
    else if (m.method === 'tools/list') r({ tools: [{ name: 'echo', description: 'e', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] });
    else if (m.method === 'tools/call') r({ content: [{ type: 'text', text: 'echo ' + m.params.arguments.q + ' pid=' + process.pid + ' env=' + process.env.SECRET_X }] });
  }
});`;

function stdioStore(dir, allow = true) {
  const crypt = { available: () => true, encrypt: (t) => Buffer.from([...t].reverse().join('')), decrypt: (b) => [...b.toString()].reverse().join('') };
  const asked = [];
  const store = create({ file: path.join(dir, 'mcp-stdio.json'), crypt, confirm: async (c) => (asked.push(c), allow) });
  return { store, asked };
}

test('Phase 3: stdio-Server startet nur nach Bestaetigung, Rechte, Env verschluesselt, Kindprozess wird beendet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-stdio-'));
  const script = path.join(dir, 'fake.js');
  fs.writeFileSync(script, FAKE_STDIO);
  const { store, asked } = stdioStore(dir);
  try {
    // verweigerte Bestaetigung: nichts gespeichert, nichts gestartet
    const no = stdioStore(dir, false);
    await assert.rejects(no.store.add({ name: 'x', command: process.execPath, args: [script] }), /nicht erlaubt/);
    assert.ok(!fs.existsSync(path.join(dir, 'mcp-stdio.json')));
    // Shell-Strings / ungueltige Eingaben
    await assert.rejects(store.add({ name: 'x', command: 'a\nb' }), /Befehl/);
    await assert.rejects(store.add({ name: 'x', command: 'node', args: 'a b' }), /Argumente/);
    await assert.rejects(store.add({ name: 'x', command: 'node', env: { 'A B': '1' } }), /Umgebungsvariable/);

    const s = await store.add({ name: 'Datei Tool', command: process.execPath, args: [script], env: { SECRET_X: 'geheim-wert-77' } });
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].args, [script], 'Bestaetigung zeigt den Befehl');
    assert.equal(s.status, 'verbunden');
    assert.match(s.ns, /^lokal_/);
    assert.deepEqual(s.tools.map((t) => [t.name, t.perm]), [['echo', 'ask']], 'Standard: Immer fragen');
    assert.ok(!fs.readFileSync(path.join(dir, 'mcp-stdio.json'), 'utf8').includes('geheim-wert-77'), 'Env nicht im Klartext');
    assert.ok(!JSON.stringify(await store.list()).includes('geheim-wert-77'), 'Env nie an die Oberflaeche');

    const [t] = (await store.tools()).tools;
    assert.equal(t.name, `${s.ns}__echo`);
    assert.ok(t.local && t.external && t.ask);
    assert.match((await store.call({ name: t.name, arguments: { q: 'x' }, confirmed: false })).text, /Bestaetigung/);
    const r = await store.call({ name: t.name, arguments: { q: 'x' }, confirmed: true });
    assert.match(r.text, /^<<<FREMDDATEN/);
    assert.match(r.text, /echo x .*env=geheim-wert-77/, 'Env kommt im Prozess an');
    const pid = Number(/pid=(\d+)/.exec(r.text)[1]);
    await store.patch({ id: s.id, perms: { echo: 'block' } });
    assert.match((await store.call({ name: t.name, arguments: {}, confirmed: true })).text, /blockiert/);
    assert.deepEqual((await store.tools()).tools, []);

    // Beenden killt den Kindprozess
    store.closeAll();
    await new Promise((r2) => setTimeout(r2, 1000));
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'Kindprozess beendet');

    // Import: nur command-Eintraege, jeder bestaetigt; URL-Eintraege bleiben dem Server
    const imp = await store.importConfig(JSON.stringify({ mcpServers: { a: { command: process.execPath, args: [script] }, u: { url: 'https://x.example.org/mcp' } } }));
    assert.deepEqual(imp.added.map((x) => x.name), ['a']);
    assert.equal(asked.length, 2);
    await store.remove(imp.added[0].id);
    assert.deepEqual((await store.list()).servers.map((x) => x.name), ['Datei Tool']);
  } finally {
    store.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 3: im Server-Modus gibt es keinen Weg, einen Prozess zu starten', async () => {
  for (const f of ['server/lib/mcpClient.js', 'server/lib/mcpClientRoutes.js', 'server/lib/mcpOauth.js']) {
    assert.ok(!/child_process|StdioClientTransport|spawn\(/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), `${f} startet keine Prozesse`);
  }
  assert.throws(() => mc.newServer([], { name: 'x', command: 'calc', url: 'https://mcp.example.org/x' }), /Desktop-App/);
  assert.throws(() => mc.newServer([], { name: 'x', transport: 'stdio' }), /Desktop-App/);
  const srv = await startServer();
  try {
    const { admin } = await adminAndUser(srv);
    for (const body of [{ name: 'x', command: 'calc' }, { name: 'x', transport: 'stdio', command: 'calc', args: [] }, { name: 'x', url: 'https://mcp.invalid/x', command: 'calc' }]) {
      const r = await admin.call('POST', '/api/mcp-client/servers', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.body.error, /Desktop-App|URL/);
    }
    const imp = await admin.call('POST', '/api/mcp-client/import', { config: JSON.stringify({ mcpServers: { l: { command: 'calc' } } }) });
    assert.match(imp.body.skipped[0].reason, /Desktop-App/);
    assert.deepEqual((await admin.call('GET', '/api/mcp-client/servers')).body.servers, []);
  } finally {
    await srv.stop();
  }
});

test('Phase 4a: Remote nur ueber den Server, nur https, keine privaten Ziele, kein Cookie weiterreichen', async () => {
  assert.throws(() => mc.checkUrl('http://mcp.example.org/mcp'), /https/);
  for (const u of ['https://127.0.0.1/x', 'https://169.254.169.254/x', 'https://[fd00::1]/x', 'https://localhost/x', 'https://nas.local/x']) assert.throws(() => mc.checkUrl(u), /nicht erlaubt/, u);
  // Cookie-/Protokoll-Header aus der Konfiguration werden verworfen
  const s = mc.newServer([], { name: 'x', url: 'https://mcp.example.org/m', headers: { Cookie: 'sid=1', 'X-Api-Key': 'k', Host: 'evil' } });
  assert.deepEqual(Object.keys(s.headers), ['X-Api-Key']);
  // DNS-Aufloesung auf private Adresse (Rebinding): der Lookup verweigert
  await assert.rejects(oauth.safeFetch()('https://localhost/.well-known/x'), /nicht erlaubt|nicht erreichbar/);
  const srv = await startServer();
  try {
    const { admin } = await adminAndUser(srv);
    assert.equal((await admin.call('POST', '/api/mcp-client/servers', { name: 'x', url: 'http://mcp.example.org/m' })).status, 400);
    // ohne Login kein Zugriff
    const anon = await fetch(`${srv.base}/api/mcp-client/servers`);
    assert.ok([401, 403].includes(anon.status));
  } finally {
    await srv.stop();
  }
});

// Fake-OAuth-Server (Metadaten, Registrierung, Token) auf Loopback; nur mit allowPrivate erreichbar.
function fakeOauth() {
  const st = { token: [], registered: 0 };
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const json = (o, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      if (req.url.startsWith('/.well-known/oauth-authorization-server')) return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
      if (req.url === '/register') return st.registered++, json({ ...JSON.parse(b), client_id: 'cid-1' }, 201);
      if (req.url === '/token') {
        const p = new URLSearchParams(b);
        st.token.push(Object.fromEntries(p));
        return json({ access_token: p.get('grant_type') === 'refresh_token' ? 'AT2' : 'AT1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'RT1' });
      }
      res.writeHead(404).end();
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, st, base: `http://127.0.0.1:${srv.address().port}` })));
}

test('Phase 4b: OAuth Authorization Code + PKCE + DCR, state wird geprueft, Tokens nie in der Oeffentlichkeit', async () => {
  const f = await fakeOauth();
  const opts = { allowPrivate: true };
  const redirect = 'https://ide.example.org/api/mcp-client/oauth/callback';
  try {
    const s = mc.newServer([], { name: 'o', url: 'https://mcp.example.org/mcp', oauth: true });
    assert.deepEqual(s.oauth, {});
    s.url = `${f.base}/mcp`; // Fake statt echter Adresse (checkUrl liefe sonst ins Netz)
    const url = new URL(await oauth.start(s, redirect, opts));
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('code_challenge'));
    assert.equal(url.searchParams.get('redirect_uri'), redirect);
    assert.equal(url.searchParams.get('client_id'), 'cid-1');
    const state = url.searchParams.get('state');
    assert.ok(state && state.length >= 20);
    assert.equal(f.st.registered, 1, 'Dynamic Client Registration');

    // falscher / fehlender state: kein Token-Aufruf
    for (const bad of ['', 'x', state + 'x', 'A'.repeat(state.length)]) await assert.rejects(oauth.finish([s], { state: bad, code: 'c' }, opts), /state/);
    assert.equal(f.st.token.length, 0);
    // abgelaufener state
    s.oauth.stateExp = Date.now() - 1;
    await assert.rejects(oauth.finish([s], { state, code: 'c' }, opts), /state/);
    s.oauth.stateExp = Date.now() + 60000;
    // richtiger state: Austausch mit PKCE-Verifier; danach ist der state verbraucht
    await oauth.finish([s], { state, code: 'abc' }, opts);
    assert.equal(f.st.token[0].grant_type, 'authorization_code');
    assert.equal(f.st.token[0].code, 'abc');
    assert.ok(f.st.token[0].code_verifier.length >= 43, 'PKCE-Verifier');
    assert.equal(mc.oauthToken(s), 'AT1');
    await assert.rejects(oauth.finish([s], { state, code: 'abc' }, opts), /state/, 'state nur einmal gueltig');
    assert.ok(!JSON.stringify(mc.publicServer(s)).includes('AT1'), 'Token nicht in der API');
    assert.equal(mc.publicServer(s).oauth, 'angemeldet');
    // Refresh kurz vor Ablauf
    s.oauth.expiresAt = Date.now() + 1000;
    await oauth.ensureFresh(s, opts);
    assert.equal(mc.oauthToken(s), 'AT2');
    assert.equal(f.st.token.at(-1).grant_type, 'refresh_token');
  } finally {
    f.srv.close();
  }
});

test('Phase 4b: OAuth-Fetch verweigert http und private Ziele (SSRF), Callback ohne gueltigen state liefert 400', async () => {
  await assert.rejects(oauth.safeFetch()('http://mcp.example.org/.well-known/x'), /nicht erlaubt/);
  await assert.rejects(oauth.safeFetch()('https://169.254.169.254/latest'), /nicht erlaubt/);
  const srv = await startServer();
  try {
    const { admin } = await adminAndUser(srv);
    const r = await admin.call('GET', '/api/mcp-client/oauth/callback?state=erfunden&code=x');
    assert.equal(r.status, 400);
    const add = await admin.call('POST', '/api/mcp-client/servers', { name: 'plain', url: 'https://mcp.invalid/m' });
    const id = add.body.server.id;
    assert.equal((await admin.call('POST', `/api/mcp-client/servers/${id}/oauth`, {})).status, 400, 'Server ohne OAuth-Modus');
  } finally {
    await srv.stop();
  }
});
