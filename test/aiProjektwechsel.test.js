// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #273: Projektwechsel während eines KI-Laufs: kein Werkzeugaufruf trägt die neue Projekt-ID.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const esbuild = require('esbuild');

// Gerade so viel DOM, wie das Panel anfasst
const fakeEl = () => ({
  querySelectorAll: () => ['excerpt', 'whole', 'selection', 'errors', 'files'].map((aiCtx) => Object.assign(fakeEl(), { dataset: { aiCtx } })),
  children: [], handlers: {}, dataset: {}, style: {}, value: '', textContent: '', checked: false,
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  set innerHTML(v) { this.children = []; },
  get innerHTML() { return ''; },
  get options() { return this.children; },
  append(...c) { this.children.push(...c); },
  appendChild(c) { this.children.push(c); },
  replaceChildren(...c) { this.children = c; },
  addEventListener(t, fn) { this.handlers[t] = fn; },
  removeEventListener() {},
  querySelector: () => fakeEl(),
  setAttribute() {}, focus() {}, remove() {},
});

const bundle = () => esbuild.build({
    stdin: { contents: "export * from './aiPanel.js'; export { setProjectId } from './api.js';", resolveDir: path.join(__dirname, '../client/src') },
    bundle: true, format: 'esm', write: false, logLevel: 'silent',
    plugins: [{ name: 'fake', setup(b) {
      b.onResolve({ filter: /mcpClientSettings/ }, () => ({ path: 'x', namespace: 'fake' }));
      b.onLoad({ filter: /./, namespace: 'fake' }, () => ({ contents: 'export const renderMcpClientSection = () => {};' }));
    } }],
});

test('Werkzeugaufrufe eines laufenden Auftrags bleiben beim Ausgangsprojekt', async () => {
  const { outputFiles } = await bundle();
  const els = {};
  globalThis.document = { cookie: '', getElementById: (id) => (els[id] ||= fakeEl()), createElement: fakeEl };
  globalThis.window = { addEventListener() {}, dispatchEvent() {} };
  globalThis.localStorage = { getItem: () => JSON.stringify({ baseUrl: 'http://localhost:1/v1', model: 'm', mode: 'agent' }), setItem() {} };

  const calls = []; // [url, X-Project-Id]
  let mod, panel;
  const reply = (data) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => data });
  let turns = 0;
  globalThis.fetch = async (url, init = {}) => {
    init.signal?.throwIfAborted(); // wie echtes fetch
    if (url.startsWith('http://localhost:1')) {
      const call = (id) => ({ id, type: 'function', function: { name: 'read_file', arguments: '{}' } });
      return reply({ choices: [{ message: turns++ ? { content: 'fertig' } : { tool_calls: [call('1'), call('2')] } }] });
    }
    calls.push([url, init.headers['X-Project-Id']]);
    if (url === '/api/ai/tools') {
      // Wechsel mitten im Lauf, noch vor Sicherung und Werkzeugen (wie main.js loadProject)
      panel.projectChanged('neu');
      mod.setProjectId('neu');
      return reply({ mode: 'agent', tools: [{ name: 'read_file', perm: 'read' }] });
    }
    return reply({ tools: [], text: 'ok' });
  };
  mod = await import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
  mod.setProjectId('alt');
  panel = mod.setupAiPanel({ editorMgr: { getActivePath: () => null, getSelection: () => ({ text: '' }) } });
  els['ai-input'].value = 'mach was';
  els['ai-send'].handlers.click();
  await new Promise((r) => setTimeout(r, 200));

  assert.ok(calls.some(([u]) => u === '/api/ai/snapshot'), 'Lauf kam bis zur Sicherung');
  assert.deepStrictEqual(calls.filter(([, id]) => id !== 'alt'), []);
  assert.strictEqual(turns, 0, 'abgebrochen: das Modell wird nicht mehr gefragt');
  assert.deepStrictEqual(els['ai-log'].children.map((c) => c.textContent), ['Der laufende KI-Auftrag wurde abgebrochen, weil du das Projekt gewechselt hast.']);
});

test('„Mit KI erklären“ lässt das Häkchen für Kompilierfehler stehen (#276)', async () => {
  const { outputFiles } = await bundle();
  const els = {};
  const boxes = ['excerpt', 'whole', 'selection', 'errors', 'files'].map((aiCtx) => Object.assign(fakeEl(), { dataset: { aiCtx } }));
  globalThis.document = { cookie: '', body: fakeEl(), querySelectorAll: () => [], getElementById: (id) => (els[id] ||= id === 'ai-panel' ? Object.assign(fakeEl(), { querySelectorAll: () => boxes }) : fakeEl()), createElement: fakeEl };
  globalThis.window = { addEventListener() {}, dispatchEvent() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  const mod = await import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text + '\n//2'));
  const panel = mod.setupAiPanel({ editorMgr: { getActivePath: () => null, getSelection: () => ({ text: '' }) }, getLastResult: () => null, getProjectId: () => 'p', getRole: () => 'owner' });
  const errors = boxes[3];
  errors.checked = true;
  panel.explainError({ message: 'Undefined control sequence' });
  assert.strictEqual(errors.checked, true);
});
