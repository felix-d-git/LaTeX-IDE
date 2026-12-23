// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Englische Oberfläche: Servertexte werden am deutschen Original erkannt, erst danach übersetzt.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const esbuild = require('esbuild');

const load = async (file) => {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(__dirname, '..', 'client/src', file)], bundle: true, format: 'esm', write: false });
  globalThis.document = { documentElement: { lang: 'en' } };
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
};

test('registerResult: Bestätigungsmail wird auch auf Englisch erkannt', async () => {
  const { registerResult } = await load('authView.js');
  const res = registerResult({ needsVerification: true, message: 'Fast geschafft: Wir haben dir eine Bestätigungsmail an b@example.test geschickt.' });
  assert.equal(res.title, 'Please confirm your e-mail');
  assert.match(res.text, /after clicking the link/);
  assert.equal(registerResult({ needsVerification: true, message: 'Admin muss bestätigen.' }).title, 'Confirmation required');
});

test('limitError und releaseError auf Englisch', async () => {
  const { limitError, releaseError } = await load('profileDialog.js');
  assert.match(limitError('zipLimitMb: x'), /^Max\. size of a zip upload \(MB\): x$/);
  assert.equal(limitError('unbekannt: x'), 'unbekannt: x');
  assert.match(releaseError('GitHub HTTP 429 (Release v1.0.0)'), /rate limit/);
  assert.match(releaseError('fetch failed'), /No connection/);
});
