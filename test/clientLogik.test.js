// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Oberflächenfreie Logik aus Client-Modulen ohne eigenen Test (#282).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { register } = require('node:module');
const esbuild = require('esbuild');

// package.json sagt "commonjs", der Client-Code ist aber ESM.
register(
  'data:text/javascript,' +
    encodeURIComponent(`export async function load(url, c, next) {
      if (!url.includes('/client/src/')) return next(url, c);
      if (!url.endsWith('.json')) return next(url, { ...c, format: 'module' });
      // lang/en.json: esbuild importiert JSON ohne Attribut, Node nicht.
      const r = await next(url, { ...c, format: 'json', importAttributes: { type: 'json' } });
      return { format: 'module', shortCircuit: true, source: 'export default ' + r.source };
    }`)
);
const SRC = path.join(__dirname, '..', 'client', 'src');
const load = (file) => import(pathToFileURL(path.join(SRC, file)).href);
// Gebündelt laden (Module mit npm-Importen).
async function bundle(file) {
  const r = await esbuild.build({ stdin: { contents: fs.readFileSync(path.join(SRC, file), 'utf8'), resolveDir: SRC }, bundle: true, format: 'esm', write: false, logLevel: 'silent' });
  return import('data:text/javascript,' + encodeURIComponent(r.outputFiles[0].text));
}

test('fixHint: Vorschlag je nach Fehlertext und Quellzeile', async () => {
  const { fixHint } = await load('fixHint.js');
  assert.match(fixHint('Extra }, or forgotten $.', 'a}'), /zu viel/);
  assert.match(fixHint('Runaway argument?', '\\textbf{a'), /schließende/);
  assert.match(fixHint('Undefined control sequence.', 'Text \\fooo '), /\\fooo unbekannt/);
  assert.match(fixHint("LaTeX Error: File `tikz.sty' not found."), /tikz\.sty fehlt/);
  assert.strictEqual(fixHint('Overfull hbox'), '');
  assert.strictEqual(fixHint(undefined), '');
});

test('fileKind: Vorschauart nach Endung', async () => {
  const { fileKind } = await load('previewManager.js');
  assert.deepStrictEqual(['a.PNG', 'b.d/x.pdf', 'main.tex', 'Makefile', 'x.pdf.tex'].map(fileKind), ['image', 'pdf', 'text', 'text', 'text']);
});

test('Gliederung: Ebenen, Zeilen, verschachtelte Titel, keine Kommentare', async () => {
  const { parseOutline } = await load('outline.js');
  const doc = ['\\chapter{Eins}', '% \\section{aus}', '  \\section*[kurz]{Ein \\emph{wichtiger} Teil}', '\\subsection{}', 'Text \\section{mitten}'].join('\n');
  assert.deepStrictEqual(parseOutline(doc), [
    { level: 1, title: 'Eins', line: 1 },
    { level: 2, title: 'Ein wichtiger Teil', line: 3 },
    { level: 3, title: 'subsection', line: 4 },
  ]);
});

test('linkify: nur https und eigene Pfade werden Links, kein HTML', async () => {
  const { linkify } = await bundle('helpDialog.js');
  globalThis.document = { createElement: () => ({}) };
  const parts = [];
  linkify({ append: (...p) => parts.push(...p) }, '<b> [a](https://example.test) [b](/licenses) [c](javascript:alert) [d](//evil.test) [e](http://x.test)');
  delete globalThis.document;
  assert.deepStrictEqual(parts.filter((p) => typeof p !== 'string').map((a) => [a.href, a.rel]), [['https://example.test', 'noopener'], ['/licenses', 'noopener']]);
  assert.ok(parts.join('').startsWith('<b> '));
});

test('Vervollständigung: Befehle, Umgebungen, Labels, Literatur nach Einstellung', async () => {
  const { latexCompletionSource, REFERENCES_KEY } = await load('latexCompletions.js');
  const { EditorState } = await import('@codemirror/state');
  const { CompletionContext } = await import('@codemirror/autocomplete');
  const store = {};
  globalThis.localStorage = { getItem: (k) => store[k] ?? null };
  globalThis.document = { cookie: '' };
  globalThis.window = { dispatchEvent() {} };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ labels: ['sec:a'], bibKeys: [{ key: 'mueller', author: 'Müller and Zett', title: 'Laser', file: 'a.bib' }, { key: 'otto', author: 'Otto', title: 'Optik', file: 'b.bib' }] });
  const complete = (doc) => latexCompletionSource(new CompletionContext(EditorState.create({ doc }), doc.length, false));
  const labels = async (doc) => (await complete(doc)).options.map((o) => o.label);
  try {
    assert.ok((await labels('\\sec')).includes('\\section'));
    assert.ok((await labels('\\begin{ite')).includes('itemize'));
    assert.strictEqual(await complete('nur Text'), null);
    assert.deepStrictEqual(await labels('\\ref{'), ['sec:a']);
    // erweiterte Suche trifft auch den Titel; nur der letzte Schlüssel wird ersetzt
    const r = await complete('\\cite{otto, las');
    assert.deepStrictEqual([r.from, r.options.map((o) => o.label), r.options[0].detail], ['\\cite{otto, '.length, ['mueller'], 'Müller']);
    store[REFERENCES_KEY] = JSON.stringify({ search: 'basic', bibFiles: ['b.bib', 'weg.bib'] });
    assert.deepStrictEqual(await labels('\\cite{'), ['otto']);
    store[REFERENCES_KEY] = 'kaputt{';
    assert.deepStrictEqual(await labels('\\cite{'), ['mueller', 'otto']);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.localStorage;
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('connectWs: erneutes Abonnieren nach Abriss, Ende bei abgelaufener Sitzung', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const socks = [];
  class FakeWs {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.readyState = 0;
      socks.push(this);
    }
    send(d) { this.sent.push(JSON.parse(d)); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; return this.onclose(); }
  }
  const real = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
  let status = 200;
  Object.assign(globalThis, { WebSocket: FakeWs, location: { protocol: 'https:', host: 'ide.example.test' }, fetch: async () => ({ status }) });
  try {
    const { connectWs, wsSubscribe } = await load('wsClient.js');
    const got = [];
    let again = 0;
    let out = 0;
    connectWs({ changed: (m) => got.push(m.n) }, { onReconnect: () => again++, onUnauthorized: () => out++ });
    assert.strictEqual(socks[0].url, 'wss://ide.example.test/ws');
    wsSubscribe('P'); // noch nicht offen -> beim Öffnen nachholen
    socks[0].open();
    assert.deepStrictEqual(socks[0].sent, [{ type: 'subscribe', projectId: 'P' }]);
    socks[0].onmessage({ data: 'kein JSON' });
    socks[0].onmessage({ data: '{"type":"changed","n":1}' });
    assert.deepStrictEqual(got, [1]);

    await socks[0].close();
    t.mock.timers.tick(1000);
    socks[1].open();
    assert.strictEqual(again, 1);
    assert.deepStrictEqual(socks[1].sent, [{ type: 'subscribe', projectId: 'P' }]);

    status = 401;
    await socks[1].close();
    t.mock.timers.tick(60000);
    assert.deepStrictEqual([out, socks.length], [1, 2]);
  } finally {
    Object.assign(globalThis, real);
    delete globalThis.location;
  }
});
