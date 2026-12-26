// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Offline filter for messages: same decision in the German and the English interface.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const esbuild = require('esbuild');

for (const lang of ['de', 'en']) {
  test(`offline: Rauschen erkannt, Wichtiges kommt durch (${lang})`, async () => {
    const { outputFiles } = await esbuild.build({
      stdin: { contents: "export * from './offlineNoise.js'; export { t, tServer } from './i18n.js';", resolveDir: path.join(__dirname, '../client/src') },
      bundle: true, format: 'esm', write: false,
    });
    globalThis.document = { documentElement: { lang } };
    const m = await import(`data:text/javascript;base64,${Buffer.from(`${outputFiles[0].text}\n//${lang}`).toString('base64')}`);
    delete globalThis.document;
    const open = (why) => m.t`Datei kann nicht geöffnet werden: ${'a.tex'}\n${why}`;
    for (const noise of [
      open(m.tServer('Server nicht erreichbar (offline).')),
      open(m.t('Server nicht erreichbar und keine lokale Kopie vorhanden.')),
      m.t`Fehler beim Löschen: ${'Failed to fetch'}`,
    ]) assert.equal(m.isOfflineNoise(noise), true, noise);
    for (const important of [
      open(m.t('Offline – diese Datei wurde auf diesem Gerät noch nie geöffnet und ist daher nicht zwischengespeichert.')),
      'a.offline-konflikt.tex',
      m.t('PDF konnte nicht heruntergeladen werden.'),
    ]) assert.equal(m.isOfflineNoise(important), false, important);
  });
}
