// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #259: ein abgebrochener ZIP-Download hält Archiv und Dateien nicht offen.
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('stream');
const pipeZip = require('../server/lib/pipeZip');

const run = async (end) => {
  const archive = Object.assign(new PassThrough(), { aborted: 0, abort() { this.aborted++; } });
  const res = new PassThrough().resume();
  pipeZip(archive, res);
  archive.write('x');
  end(archive, res);
  await new Promise((r) => res.on('close', r));
  return archive.aborted;
};

test('Abbruch durch den Client bricht das Archiv ab, ein fertiger Download nicht', async () => {
  assert.strictEqual(await run((a, res) => res.destroy()), 1);
  assert.strictEqual(await run((a) => a.end()), 0);
});
