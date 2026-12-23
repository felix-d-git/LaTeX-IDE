// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// server/lib/userContent.js (#113, #282): was darf inline, was bekommt die Sandbox.
const test = require('node:test');
const assert = require('node:assert');
const { rawMime, isPdf, setUserContentHeaders, USER_CONTENT_CSP } = require('../server/lib/userContent');

const headers = (type) => {
  const h = {};
  setUserContentHeaders({ setHeader: (k, v) => (h[k] = v) }, type);
  return h;
};

test('rawMime: nur Vorschautypen inline, HTML und Unbekanntes als Download', () => {
  assert.strictEqual(rawMime('a/B.SVG'), 'image/svg+xml');
  assert.strictEqual(rawMime('x.pdf'), 'application/pdf');
  for (const f of ['x.html', 'x.js', 'x.xhtml', 'pdf', 'x.svg.html', undefined]) assert.strictEqual(rawMime(f), 'application/octet-stream', String(f));
});

test('Header: nosniff immer, Sandbox-CSP für alles außer PDF', () => {
  assert.match(USER_CONTENT_CSP, /default-src 'none'.*sandbox/);
  for (const t of ['image/svg+xml', 'text/html', 'application/pdfx', undefined]) {
    assert.deepStrictEqual(headers(t), { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': USER_CONTENT_CSP }, String(t));
  }
  assert.deepStrictEqual(headers('Application/PDF; x=1'), { 'X-Content-Type-Options': 'nosniff' });
  assert.ok(!isPdf('text/application/pdf'));
});
