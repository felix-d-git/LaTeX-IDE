// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Wortzählung aus der Quelle, ohne Kompilat (#271).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startServer, client, rootOf, ADMIN_PASSWORD } = require('./_server');

test('Zählt ohne Kompilieren und immer den aktuellen Stand, auch aus \\input', async () => {
  const srv = await startServer();
  test.after(() => srv.stop());
  const admin = client(srv.base);
  await admin.login('admin', ADMIN_PASSWORD);
  const root = rootOf(srv, (await admin.call('POST', '/api/projects/create', { name: 'Zahl' })).body);
  await admin.call('POST', '/api/projects/open', { root });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\begin{document}\neins zwei \\input{teil}\n\\end{document}\n');
  fs.writeFileSync(path.join(root, 'teil.tex'), 'drei');
  const first = await admin.call('GET', '/api/wordcount');
  assert.strictEqual(first.status, 200, first.text);
  fs.writeFileSync(path.join(root, 'teil.tex'), 'drei vier fuenf');
  const second = await admin.call('GET', '/api/wordcount');
  assert.strictEqual(second.body.words - first.body.words, 2);
});
