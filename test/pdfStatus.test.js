// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #293: vorhandenes PDF nach dem Öffnen finden und "veraltet" anhand der Änderungszeiten melden.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startServer, client, adminAndUser, rootOf } = require('./_server');
const { compile, pdfStatus, ensureFormat } = require('../server/lib/compile');

const age = (file, secondsAgo) => fs.utimesSync(file, new Date(Date.now() - secondsAgo * 1000), new Date(Date.now() - secondsAgo * 1000));
const hasTex = spawnSync('latexmk', ['-v'], { windowsHide: true }).status === 0;

test('GET /api/pdf/status: neu geöffnet, Quelldatei geändert, Download, Zugriff', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const { admin, user } = await adminAndUser(srv);
  const made = (await admin.call('POST', '/api/projects/create', { name: 'PdfAlt' })).body;
  const h = { 'X-Project-Id': made.projectId };
  const tree = (await admin.call('GET', '/api/tree', undefined, h)).body;
  const status = async () => (await admin.call('GET', '/api/pdf/status', undefined, h)).body;
  assert.deepStrictEqual(await status(), { path: null, stale: false });

  const me = (await admin.call('GET', '/api/auth/me')).body;
  const root = rootOf(srv, made);
  const main = path.join(root, tree.mainFile);
  const out = path.join(root, '.latex-ide-out', `u-${(me.user || me).id}`);
  const pdf = path.join(out, tree.mainFile.replace(/\.tex$/, '.pdf'));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(pdf, '%PDF-1.4\n');
  for (const f of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (f.isFile() && f.name !== path.basename(pdf)) age(path.join(f.parentPath, f.name), 100);
  }
  age(pdf, 50);
  const fresh = await status();
  assert.strictEqual(fresh.stale, false);
  assert.strictEqual((await admin.call('GET', `/api/pdf?path=${encodeURIComponent(fresh.path)}`, undefined, h)).status, 200);

  fs.writeFileSync(path.join(out, 'main.aux'), 'x'); // Kompilier-Ausgabe zählt nicht
  assert.strictEqual((await status()).stale, false);

  const download = () => fetch(`${srv.base}/api/projects/PdfAlt/download/pdf`, { headers: { Cookie: Object.entries(admin.jar).map((c) => c.join('=')).join('; ') } });
  assert.doesNotMatch((await download()).headers.get('content-disposition'), /veraltet/);
  fs.appendFileSync(main, '% neu\n');
  assert.strictEqual((await status()).stale, true);
  assert.match((await download()).headers.get('content-disposition'), /PdfAlt-veraltet\.pdf/);

  assert.strictEqual((await client(srv.base).call('GET', '/api/pdf/status', undefined, h)).status, 401);
  const foreign = await user.call('GET', '/api/pdf/status', undefined, h);
  assert.ok(foreign.status >= 400, `fremdes Projekt: ${foreign.status} ${foreign.text}`);
});

test('Kompilieren: PDF trägt die Zeit des Starts, der Hinweis verschwindet', { skip: !hasTex && 'latexmk fehlt', timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-stale-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const main = path.join(root, 'main.tex');
  fs.writeFileSync(main, '\\documentclass{article}\\begin{document}x\\end{document}\n');
  await ensureFormat('pdflatex'); // asked once per process, not part of the run
  const t0 = Date.now();
  const r = await compile(root, 'main.tex', {});
  assert.strictEqual(r.success, true, r.log);
  const pdf = path.join(root, r.pdfPath);
  // Änderungen während des Laufs müssen neuer sein als das PDF
  assert.ok(fs.statSync(pdf).mtimeMs - t0 < 100, `PDF-Zeit ${fs.statSync(pdf).mtimeMs - t0} ms nach Start`);
  assert.strictEqual(pdfStatus(root, pdf, 'main.tex').stale, false);
});
