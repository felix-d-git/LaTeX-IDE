// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Dashboard, Anmeldung, Profil und MCP-Tab (#271, #294).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const { startServer, client, ADMIN_PASSWORD } = require('./_server.js');

const src = path.join(__dirname, '../client/src');
async function load(file) {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(src, file)], bundle: true, format: 'esm', write: false, logLevel: 'silent' });
  return import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
}

// Zuerst: die DOM-Tests darunter ersetzen fetch, CustomEvent und weitere Globale.
test('Server: Einladungsprüfung, Label-Namen, Audit-Namen, MCP-Token-Kennung', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const admin = client(srv.base);
  await admin.login('admin', ADMIN_PASSWORD);
  const api = async (...a) => (await admin.call(...a)).body;

  await t.test('Einladungsprüfung verrät nur gültig/ungültig und ist begrenzt', async () => {
    const anon = client(srv.base); // wie die Anmeldeseite: erst /me (CSRF-Cookie)
    await anon.call('GET', '/api/auth/me');
    const check = (token) => anon.call('POST', '/api/auth/invite-check', { token });
    const { token } = await api('POST', '/api/admin/invites');
    const ok = await check(token);
    assert.deepStrictEqual([ok.status, ok.body], [200, { ok: true }]);
    let last;
    for (let i = 0; i < 31; i++) last = await check('falsch');
    assert.strictEqual(last.status, 429);
  });

  await t.test('Label-Namen ohne Groß-/Kleinschreibung eindeutig', async () => {
    const color = (await api('GET', '/api/projects/list')).labelColors;
    const add = (name) => admin.call('POST', '/api/labels', { name, color: color[0] });
    const a = (await add('Uni')).body;
    const dup = await add('  uNI ');
    assert.strictEqual(dup.status, 400);
    assert.match(dup.body.error, /gibt es schon/);
    const b = (await add('Privat')).body;
    assert.strictEqual((await admin.call('PUT', `/api/labels/${b.id}`, { name: 'UNI', color: color[0] })).status, 400);
    assert.strictEqual((await admin.call('PUT', `/api/labels/${a.id}`, { name: 'UNI', color: color[1] })).status, 200);
  });

  await t.test('Audit zeigt Namen, gelöschte Konten als solche; MCP liefert die Token-Kennung', async () => {
    const created = await api('POST', '/api/auth/mcp-token', { name: 'n', perms: ['read'], allProjects: true });
    const { tokens } = await api('GET', '/api/auth/mcp-tokens');
    assert.strictEqual(created.id, tokens[0].id);
    fs.appendFileSync(path.join(srv.dataDir, 'audit.log'), JSON.stringify({ t: new Date().toISOString(), event: 'weg', user: '12345678-aaaa-bbbb' }) + '\n');
    const { entries } = await api('GET', '/api/admin/audit');
    assert.strictEqual(entries.find((e) => e.event === 'mcp_token_created').userName, 'admin');
    assert.strictEqual(entries.find((e) => e.event === 'weg').userName, 'gelöschtes Konto (12345678)');
  });
});

// Gerade so viel DOM, wie authView und mcpTab brauchen.
let focused = null;
function element(tag = 'div') {
  const listeners = {};
  const classes = new Set();
  const e = {
    tag, children: [], parent: null, textContent: '', value: '', className: '', style: {}, dataset: {},
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
    get isConnected() { return !!this.parent; },
    append(...nodes) { for (const n of nodes) if (typeof n === 'object') { n.parent = this; this.children.push(n); } },
    appendChild(n) { this.append(n); return n; },
    after() {},
    replaceWith(n) { const p = this.parent; if (!p) return; p.children.splice(p.children.indexOf(this), 1, n); n.parent = p; this.parent = null; },
    set innerHTML(_) { for (const c of this.children) c.parent = null; this.children = []; },
    addEventListener(type, fn) { listeners[type] = fn; },
    click() { return listeners.click?.(); },
    setAttribute() {}, select() {},
    focus() { focused = this; },
  };
  return e;
}
const all = (e) => [e, ...e.children.flatMap(all)];
const tick = () => new Promise((r) => setTimeout(r, 10));

function browser(search, answer) {
  const byId = {};
  globalThis.document = { cookie: '', getElementById: (id) => (byId[id] ||= element()), createElement: element, createTextNode: (t) => ({ ...element('#text'), textContent: t }) };
  globalThis.location = { search, pathname: '/', origin: 'http://x' };
  globalThis.window = { addEventListener() {}, dispatchEvent() {}, history: { replaceState() {} } };
  globalThis.CustomEvent = class {};
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.fetch = async (url, opts) => {
    const [status, data] = answer(url, opts) || [404, {}];
    return { ok: status < 400, status, headers: { get: () => null }, json: async () => data };
  };
  return byId;
}

test('Kopie zählt hoch und bleibt in 100 Zeichen', async () => {
  const { copyName } = await load('projectsView.js');
  assert.strictEqual(copyName('X', []), 'X (Copy)');
  assert.strictEqual(copyName('X', ['x (copy)']), 'X (Copy 2)');
  assert.strictEqual(copyName('X', ['X (Copy)', 'X (Copy 2)']), 'X (Copy 3)');
  const long = 'a'.repeat(100);
  const first = copyName(long, []);
  const second = copyName(long, [first]);
  assert.strictEqual(first.length, 100);
  assert.strictEqual(second.length, 100);
  assert.ok(second.endsWith(' (Copy 2)'));
});

test('Überschrift folgt der Ansicht, Leertext unterscheidet Suche und „keine Projekte“', async () => {
  const { dashTitle, emptyState } = await load('projectsView.js');
  assert.strictEqual(dashTitle('shared'), 'Geteilt mit mir');
  assert.strictEqual(dashTitle('trash'), 'Papierkorb');
  assert.strictEqual(dashTitle('projects', 'Uni'), 'Alle Projekte – Uni');
  assert.strictEqual(emptyState('projects', false, false).create, true);
  assert.match(emptyState('projects', false, false).text, /noch kein Projekt/);
  for (const mode of ['projects', 'shared', 'archive', 'trash']) {
    assert.deepStrictEqual(emptyState(mode, true, false), { text: 'Keine Projekte gefunden.', create: false });
    assert.notStrictEqual(emptyState(mode, false, false).text, 'Keine Projekte gefunden.');
  }
});

test('Limit- und Release-Fehler sind verständlich', async () => {
  const { limitError, releaseError } = await load('profileDialog.js');
  const limits = require('../server/lib/limits.js');
  for (const key of Object.keys(limits.all())) {
    assert.throws(() => limits.validate({ [key]: 0 }), (e) => !limitError(e.message).includes(key), key);
  }
  for (const s of [403, 429]) assert.match(releaseError(`GitHub HTTP ${s} (Release v1.0.0)`), /Abfragelimit.*später erneut/);
  assert.match(releaseError('GitHub HTTP 404 (Release v1.0.0)'), /kein Release/);
  assert.match(releaseError('fetch failed'), /Keine Verbindung/);
  assert.doesNotMatch(releaseError('GitHub HTTP 500 (Release v1.0.0)'), /HTTP/);
});

async function auth(search, answer) {
  const byId = browser(search, answer);
  const { setupAuthView } = await load('authView.js');
  setupAuthView({ onAuthenticated() {} }).show();
  await tick();
  return { title: byId['auth-title'], nodes: () => all(byId['auth-body']) };
}

test('Login: Fokus liegt im Feld Benutzername', async () => {
  await auth('', () => null);
  assert.strictEqual(focused.placeholder, 'Benutzername oder E-Mail');
});

test('Einladungslink: ungültig zeigt Meldung statt Formular, gültig das Formular', async () => {
  const bad = await auth('?invite=weg', () => [400, { error: 'x' }]);
  assert.strictEqual(bad.title.textContent, 'Einladung ungültig');
  assert.ok(!bad.nodes().some((n) => n.tag === 'input'));
  assert.ok(bad.nodes().some((n) => n.textContent === 'Zur Anmeldung'));
  const good = await auth('?invite=ok', () => [200, { ok: true }]);
  assert.strictEqual(good.nodes().filter((n) => n.tag === 'input').length, 4);
});

test('MCP: widerrufener neuer Token wird nicht weiter angezeigt', async () => {
  let tokens = [];
  const byId = browser('', (url, opts) => {
    if (url === '/api/auth/mcp-token') {
      tokens = [{ id: 't1', name: 'n', perms: [], projects: null, createdAt: 0 }];
      return [200, { token: 'lmcp_geheim', id: 't1' }];
    }
    if (opts?.method === 'DELETE') tokens = [];
    return [200, { tokens, projects: [] }];
  });
  // Rückfrage (dialogs.js) sofort mit OK beantworten.
  byId['app-dialog'] = element();
  byId['app-dialog'].classList.remove = () => setTimeout(() => byId['app-dialog-form'].onsubmit({ preventDefault() {} }), 0);
  const { renderMcpTab } = await load('mcpTab.js');
  const tab = renderMcpTab();
  const button = (text) => all(tab).find((n) => n.tag === 'button' && n.textContent === text);
  const shown = () => all(tab).some((n) => n.value === 'lmcp_geheim');
  await tick();
  await button('Token erstellen').click();
  await tick();
  assert.ok(shown());
  button('Widerrufen').click();
  await tick();
  await tick();
  assert.ok(!shown());
});

test('kein alert/confirm/prompt in den Dashboard-Dateien', () => {
  for (const f of ['projectsView', 'profileDialog', 'settingsDialog', 'mcpTab', 'shareDialog', 'projectDialog', 'hotkeySettings', 'authView', 'newFileDialog', 'menuBar']) {
    assert.doesNotMatch(fs.readFileSync(path.join(src, `${f}.js`), 'utf8'), /(^|[^.\w])(alert|confirm|prompt)\s*\(|window\.(alert|confirm|prompt)/m, f);
  }
});
