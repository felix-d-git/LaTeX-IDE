// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Issue #283: the copy route must reject a bad source name before it measures any folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { startServer, adminAndUser } = require('./_server');

test('POST /api/projects/copy mit ../ ergibt 400, ohne dass gemessen wird', async () => {
  let measured;
  // Spion auf limits.dirSize in der Wegwerf-Kopie des Servers.
  const srv = await startServer({}, {
    prepare: (dir) => {
      measured = path.join(dir, 'measured.log');
      fs.appendFileSync(path.join(dir, 'server', 'lib', 'limits.js'),
        `\nconst realDirSize = module.exports.dirSize;\nmodule.exports.dirSize = (d) => { fs.appendFileSync(${JSON.stringify(measured)}, d + '\\n'); return realDirSize(d); };\n`);
    },
  });
  try {
    const { user } = await adminAndUser(srv);
    for (const name of ['../x', '../../..', '..']) {
      assert.strictEqual((await user.call('POST', '/api/projects/copy', { name, newName: 'neu' })).status, 400, name);
    }
    assert.ok(!fs.existsSync(measured), 'dirSize lief');
    await user.call('POST', '/api/projects/create', { name: 'ok' });
    assert.strictEqual((await user.call('POST', '/api/projects/copy', { name: 'ok', newName: 'ok2' })).status, 200);
    assert.ok(fs.existsSync(measured));
  } finally {
    await srv.stop();
  }
});
