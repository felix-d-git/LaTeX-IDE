// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #286: ein Passwortwechsel macht offene Zurücksetzen-Links ungültig.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-reset-'));
process.env.DATA_DIR = dir;
for (const k of ['DATA_KEY', 'VAULT_DIR']) delete process.env[k];
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('setPassword entfernt nur die Reset-Links dieses Nutzers', async () => {
  const user = (n) => ({ id: n, username: n, email: `${n}@example.test`, passwordHash: 'x' });
  fs.writeFileSync(path.join(dir, 'auth-data.json'), JSON.stringify({ users: [user('a'), user('b')] }));
  const a = require('../server/lib/auth');
  const [ta, tb] = [a.createResetToken('a'), a.createResetToken('b')];
  await a.setPassword(a.findUserByUsername('a'), 'ein-neues-passwort-123');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'auth-data.json'), 'utf8'));
  assert.deepStrictEqual(saved.resetTokens.map((t) => t.userId), ['b'], 'im selben Schreibvorgang');
  assert.strictEqual(a.consumeResetToken(ta), null);
  assert.strictEqual(a.consumeResetToken(tb).id, 'b');
});
