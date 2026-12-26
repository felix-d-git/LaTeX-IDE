// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// client/src/collab.js in Node: Provider, IndexedDB, Offline-Balken und Zwischenablage sind Attrappen,
// die API läuft über globalThis.fetch. Not a *.test.js.
const path = require('path');
const esbuild = require('esbuild');

const FAKES = {
  'y-websocket': `export class WebsocketProvider {
    constructor(url, room, doc, opts) { this.shouldReconnect = opts.shouldReconnect; this.synced = true; this.wsconnected = true; this.handlers = {};
      this.awareness = { setLocalStateField() {} }; this.bcChannel = ''; }
    connect() {} disconnect() {} destroy() {}
    on(e, fn) { (this.handlers[e] ||= []).push(fn); }
    once(e, fn) { this.on(e, fn); }
    close(code, reason) { this.synced = false; for (const fn of this.handlers['connection-close'] || []) fn({ code, reason }); }
  }`,
  'y-indexeddb': 'export class IndexeddbPersistence { whenSynced = Promise.resolve(); destroy() {} }',
  './offlineBanner.js': 'export const offlineBanner = { isOffline: () => false, set() {} };',
  './dialogs.js': 'export const showMessage = async ({ text }) => globalThis.alert(text);',
  './clipboard.js': 'export const offerText = (message, text) => globalThis.__offered.push({ message, text });',
};

let n = 0;
async function loadCollab(upload = () => ({})) {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(__dirname, '../client/src/collab.js')],
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'fakes',
        setup(b) {
          b.onResolve({ filter: /./ }, (a) => (FAKES[a.path] ? { path: a.path, namespace: 'fake' } : null));
          b.onLoad({ filter: /./, namespace: 'fake' }, (a) => ({ contents: FAKES[a.path] }));
        },
      },
    ],
  });
  const offered = (globalThis.__offered = []);
  const alerts = [];
  const mem = new Map();
  globalThis.alert = (m) => alerts.push(m);
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  globalThis.indexedDB = { deleteDatabase() {} };
  globalThis.location = { protocol: 'http:', host: 'x', origin: 'http://x' };
  globalThis.document = { cookie: '', documentElement: { style: {} } }; // CodeMirror liest das beim Laden
  globalThis.window = { dispatchEvent() {} };
  const reply = (data, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => data });
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('/api/collab/epoch')) return reply({ projectId: 'p', epoch: 'e' });
    if (url === '/api/tree/upload') {
      try {
        return reply(upload(JSON.parse(init.body)));
      } catch (e) {
        return reply({ error: e.message }, 403);
      }
    }
    return reply({}, 404);
  };
  // eigener Modulzustand je Aufruf: der Kommentar macht die data:-URL eindeutig
  const mod = await import('data:text/javascript,' + encodeURIComponent(`${outputFiles[0].text}\n//${++n}`));
  mod.setCollabProject('p');
  return { mod, offered, alerts, open: (rel) => mod.openSession(rel) };
}

module.exports = { loadCollab };
