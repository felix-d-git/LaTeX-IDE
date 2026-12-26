// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// German/English user interface: lookup, server messages, page texts, and that no text is missing in en.json.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const vm = require('vm');
const fs = require('fs');
const esbuild = require('esbuild');
const { check, literals } = require('../scripts/i18n');

const ROOT = path.join(__dirname, '..');
const load = async () => {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(ROOT, 'client/src/i18n.js')], bundle: true, format: 'esm', write: false });
  return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
};

test('t: Platzhalter, unbekannte Texte und Deutsch bleiben erhalten', async () => {
  const { createT } = await load();
  const en = createT({ 'Datei {0} in {1}': 'In {1}: file {0}', Öffnen: 'Open' });
  assert.equal(en`Datei ${'a.tex'} in ${'kap'}`, 'In kap: file a.tex');
  assert.equal(en('Öffnen'), 'Open');
  assert.equal(en('constructor'), 'constructor');
  assert.equal(en`Datei ${'{1}'} in ${'kap'}`, 'In kap: file {1}');
  assert.equal(createT(null)`Datei ${'a.tex'} in ${0}`, 'Datei a.tex in 0');
});

test('Servermeldungen: fester Text, Muster mit Werten, Unbekanntes unverändert', async () => {
  const { createServerT } = await load();
  const tr = createServerT({ 'Nicht gefunden.': 'Not found.', '"{0}" fehlt.': '"{0}" is missing.', '"{0}" in {1} fehlt.': '{1}: "{0}" is missing.', '{0}: {1}': '{0} - {1}' });
  assert.equal(tr('Nicht gefunden.'), 'Not found.');
  assert.equal(tr('"a (1).tex" fehlt.'), '"a (1).tex" is missing.');
  assert.equal(tr('"a" in kap fehlt.'), 'kap: "a" is missing.');
  assert.equal(tr('x: y'), 'x: y'); // a pattern of placeholders only matches nothing
  assert.equal(tr(undefined), undefined);
  assert.equal(createServerT(null)('Nicht gefunden.'), 'Nicht gefunden.');
});

test('translatePage: Texte und Attribute, Leerraum bleibt', async () => {
  const { translatePage } = await load();
  const text = { nodeType: 3, data: '\n  Neue\n  Datei ' };
  const attrs = { title: 'Öffnen', class: 'Öffnen' };
  const el = {
    nodeType: 1, tagName: 'BUTTON', childNodes: [text],
    hasAttribute: (a) => a in attrs, getAttribute: (a) => attrs[a], setAttribute: (a, v) => (attrs[a] = v),
  };
  translatePage(el, (s) => ({ 'Neue Datei': 'New file', Öffnen: 'Open' })[s] ?? s);
  assert.equal(text.data, '\n  New file ');
  assert.deepEqual(attrs, { title: 'Open', class: 'Öffnen' });
});

test('Sprachwahl vor dem ersten Rendern: Einstellung, sonst Browsersprache', () => {
  const code = fs.readFileSync(path.join(ROOT, 'client/theme-init.js'), 'utf8');
  const run = (stored, language) => {
    const documentElement = { dataset: {} };
    vm.runInNewContext(code, { localStorage: { getItem: (k) => (k === 'latex-ide-lang-v1' ? stored : null) }, navigator: { language }, document: { documentElement } });
    return documentElement.lang;
  };
  assert.deepEqual([run(null, 'de-AT'), run(null, 'fr'), run('en', 'de'), run('de', 'en-US'), run('<x>', 'en')], ['de', 'en', 'en', 'de', 'de']);
});

test('literals: Zeichenketten, Vorlagen, Kommentare, reguläre Ausdrücke', () => {
  const keys = literals('// "nein"\nconst a = t(\'j\\u00e4\'); /* `nein` */ x.replace(/["\'/]/g, `a${b ? "in" : 1}c`) / 2; "ende"').map((l) => l.key);
  assert.deepEqual(keys, ['jä', 'in', 'a{0}c', 'ende']);
});

test('jeder Text hat eine englische Fassung (node scripts/i18n.js)', () => {
  assert.deepEqual(check(), []);
});
