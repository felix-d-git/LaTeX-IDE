// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Einfüge-Befehle und Code-Check-Filter des Editors.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const esbuild = require('esbuild');

async function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-test-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'bundle.mjs');
  await esbuild.build({
    stdin: {
      contents: `export * from './client/src/editorCommands.js'; export { EditorState } from '@codemirror/state';`,
      resolveDir: path.join(__dirname, '..'),
    },
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
  });
  return import(pathToFileURL(out).href);
}

function fakeView(EditorState, doc, anchor = 0) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor } }),
    dispatch(spec) { view.state = view.state.update(spec).state; },
    focus() {},
  };
  return view;
}

test('Code-Check-Rand: Filter nimmt eine Liste, LanguageTool fehlt, Rest bleibt (#260)', async () => {
  const { codeCheckMarkers } = await load();
  const list = [{ source: 'LaTeX', from: 0 }, { source: 'LanguageTool', from: 1 }, { from: 2 }];
  assert.deepStrictEqual(codeCheckMarkers(list), [list[0], list[2]]);
});
