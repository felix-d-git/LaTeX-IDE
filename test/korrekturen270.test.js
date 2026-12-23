// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #270: Dateinamen, Schriftgröße, Registrierungstext, Endung im Dialog „Neue Datei“.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-namen-'));
process.env.DATA_DIR = DATA;
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));
const treeOps = require('../server/lib/treeOps');
const { createMcp } = require('../server/lib/mcp');

const PD = path.join(DATA, 'projects');
const root = path.join(PD, 'p');
fs.mkdirSync(root, { recursive: true });

const BAD = ['x?.tex', 'y<z.tex', 'a\u0001.tex', 'CON', 'con.tex', 'Lpt1.bib', 'kap./a.tex', 'ende.tex.', 'NUL/a.tex'];
const b64 = Buffer.from('x').toString('base64');

test('Anlegen, Ordner, Upload, Umbenennen lehnen unbrauchbare Namen ab', () => {
  fs.writeFileSync(path.join(root, 'ok.tex'), 'ok');
  for (const n of BAD) {
    assert.throws(() => treeOps.createFile(root, n), /Name|reserviert/, n);
    assert.throws(() => treeOps.createFolder(root, n), /Name|reserviert/, n);
  }
  for (const n of ['CON', 'aux.png', 'punkt.', 'a\u0002b']) {
    assert.throws(() => treeOps.uploadFile(root, '', n, b64), /Name|reserviert/, n);
    assert.throws(() => treeOps.renamePath(root, 'ok.tex', n), /Name|reserviert/, n);
  }
  assert.deepStrictEqual(fs.readdirSync(root), ['ok.tex']);
  assert.strictEqual(treeOps.createFile(root, 'console.tex'), 'console.tex');
});

test('Altbestand mit reservierten Namen bleibt nutzbar, verschiebbar, umbenennbar, löschbar', () => {
  fs.mkdirSync(path.join(root, 'aux'));
  fs.writeFileSync(path.join(root, 'CON.tex'), 'alt');
  treeOps.createFile(root, 'aux/neu.tex');
  assert.strictEqual(treeOps.uploadFile(root, '', 'CON.tex', b64, true), 'CON.tex');
  assert.strictEqual(treeOps.movePath(root, 'CON.tex', 'aux'), 'aux/CON.tex');
  assert.strictEqual(treeOps.renamePath(root, 'aux/CON.tex', 'frei.tex'), 'aux/frei.tex');
  treeOps.deletePath(root, 'aux');
});

test('MCP: create_file (Text und base64) und move_file prüfen ebenfalls', async () => {
  const mcp = createMcp({
    PROJECTS_DIR: PD, version: 't', mcpProjects: () => [{ id: 'p', name: 'p', shared: false }], projectIdOf: () => 'p',
    canAccessRoot: () => true, roleOf: () => 'owner', searchAllowed: () => true, pathMoved() {},
  });
  const who = { user: { id: 'u', isAdmin: true }, perms: ['read', 'create', 'move'], projects: null };
  const call = async (name, args) => (await mcp.callTool(who, { name, arguments: { project: 'p', ...args } })).content[0].text;
  fs.writeFileSync(path.join(root, 'm.tex'), 'm');
  assert.match(await call('create_file', { path: 'CON.tex' }), /reserviert/);
  assert.match(await call('create_file', { path: 'bild?.png', content: b64, encoding: 'base64' }), /ungültige Zeichen/);
  assert.match(await call('move_file', { path: 'm.tex', new_path: 'PRN.tex' }), /reserviert/);
  assert.match(await call('move_file', { path: 'm.tex', new_path: 'neu./m.tex' }), /Punkt/);
  assert.ok(fs.existsSync(path.join(root, 'm.tex')));
});

async function load(file) {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(__dirname, '../client/src', file)], bundle: true, format: 'esm', write: false, logLevel: 'silent' });
  return import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
}

test('Schriftgröße: Altwerte lesen, begrenzen, Ungültiges auf Standard', async () => {
  const { fontSizePx } = await load('fontSize.js');
  for (const [v, want] of [['16px', '16px'], ['16', '16px'], ['200px', '40px'], ['2', '8px'], ['abc', '14.5px'], ['', '14.5px'], ['1.2em', '14.5px'], [undefined, '14.5px']]) {
    assert.strictEqual(fontSizePx(v), want, String(v));
  }
});

test('Registrierung: Text richtet sich nach needsVerification', async () => {
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = { cookie: '' };
  globalThis.window = { addEventListener() {} };
  const { registerResult } = await load('authView.js');
  assert.deepStrictEqual(registerResult({ needsVerification: false, message: 'Konto angelegt. Du kannst dich jetzt anmelden.' }),
    { title: 'Konto angelegt', text: 'Konto angelegt, du kannst dich jetzt anmelden.' });
  assert.match(registerResult({ needsVerification: true, message: 'Fast geschafft: Wir haben dir eine Bestätigungsmail an b@example.test geschickt.' }).text, /Klick auf den Link/);
  const admin = 'Konto angelegt. Ein Admin muss deine E-Mail-Adresse noch bestätigen, bevor du dich anmelden kannst.';
  assert.strictEqual(registerResult({ needsVerification: true, message: admin }).text, admin);
});

test('Neue Datei: ohne Endung Hinweis, latexmkrc erlaubt', async () => {
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = { cookie: '', documentElement: { style: {} } };
  const { newFileNameError } = await load('newFileDialog.js');
  for (const n of ['notiz', 'kap.1/notiz']) assert.match(newFileNameError(n), /Endung/, n);
  for (const n of ['a.tex', 'ordner/b.bib', 'latexmkrc', '.latexmkrc']) assert.strictEqual(newFileNameError(n), '', n);
});
