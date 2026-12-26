// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Eigene Dialoge statt prompt() (#250), mit nachgebautem DOM.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const esbuild = require('esbuild');

const src = path.join(__dirname, '..', 'client', 'src');
const html = fs.readFileSync(path.join(src, '..', 'index.html'), 'utf8');

const els = {};
function element() {
  const classes = new Set();
  return {
    textContent: '', value: '', className: '',
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
    },
    setAttribute() {}, focus() {}, select() {},
  };
}
// Nur IDs aus index.html: ein Tippfehler im Modul fällt so auf.
global.document = { getElementById: (id) => (html.includes(`id="${id}"`) ? (els[id] ||= element()) : null) };

let loaded;
function load() {
  return (loaded ||= (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialog-test-'));
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const out = path.join(dir, 'bundle.mjs');
    await esbuild.build({ entryPoints: [path.join(src, 'dialogs.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
    return import(pathToFileURL(out).href);
  })());
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const el = (id) => els[`app-dialog${id && `-${id}`}`];
const submit = () => el('form').onsubmit({ preventDefault() {} });
const open = () => !el('').classList.contains('hidden');

test('kein prompt() in client/src', () => {
  for (const f of fs.readdirSync(src)) {
    if (!f.endsWith('.js')) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(src, f), 'utf8'), /(^|[^.\w])prompt\(|window\.prompt/m, f);
  }
});

test('askText: Abbrechen und Schließen liefern null, leere Eingabe wird abgelehnt', async () => {
  const { askText } = await load();
  for (const button of ['cancel', 'close']) {
    const p = askText({ title: '<b>T</b>', label: 'L', value: 'alt' });
    await tick();
    assert.strictEqual(el('title').textContent, '<b>T</b>');
    assert.strictEqual(el('input').value, 'alt');
    el(button).onclick();
    assert.strictEqual(await p, null);
    assert.ok(!open());
  }
  const p = askText({ title: 'T', label: 'L' });
  await tick();
  el('input').value = '   ';
  submit();
  assert.ok(open(), 'bleibt offen');
  assert.notStrictEqual(el('error').textContent, '');
  el('input').value = 'Name';
  submit();
  assert.strictEqual(await p, 'Name');
  assert.strictEqual(el('form').onsubmit, null, 'zweites OK löst nichts mehr aus');
});

test('askConfirm/showMessage, parallele Aufrufe nacheinander, eigene Prüfung', async () => {
  const { askText, askConfirm, showMessage } = await load();
  const a = askConfirm({ title: 'A', text: 'weg?', okText: 'Löschen', danger: true });
  const b = askConfirm({ title: 'B', text: 'x' });
  const c = showMessage({ title: 'C', text: 'y' });
  const d = askText({ title: 'D', label: 'L', validate: (v) => (v === 'gut' ? '' : 'nein') });
  await tick();
  assert.strictEqual(el('title').textContent, 'A');
  assert.strictEqual(el('ok').className, 'danger');
  submit();
  assert.strictEqual(await a, true);
  await tick();
  assert.strictEqual(el('title').textContent, 'B');
  el('cancel').onclick();
  assert.strictEqual(await b, false);
  await tick();
  assert.strictEqual(el('title').textContent, 'C');
  assert.ok(el('cancel').classList.contains('hidden'));
  submit();
  assert.strictEqual(await c, undefined);
  await tick();
  el('input').value = 'schlecht';
  submit();
  assert.strictEqual(el('error').textContent, 'nein');
  el('input').value = 'gut';
  submit();
  assert.strictEqual(await d, 'gut');
});
