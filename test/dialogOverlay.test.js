// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Jeder Dialog aus index.html muss in der Overlay-Liste von style.css stehen, sonst liegt er unter der App.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('jeder Dialog mit .modal-backdrop liegt als Overlay über der Seite', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../client', f), 'utf8');
  const ids = [...read('index.html').matchAll(/<div id="([\w-]+)"[^>]*>\s*<div class="modal-backdrop/g)].map((m) => m[1]);
  const list = read('style.css').match(/#settings-dialog, #share-dialog[^{]*/)[0];
  assert.ok(ids.includes('rescue-dialog') && ids.length > 10, ids.join());
  assert.deepStrictEqual(ids.filter((id) => !new RegExp(`#${id}(?![\\w-])`).test(list)), []);
});
