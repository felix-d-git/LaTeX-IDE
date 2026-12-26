// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Globale Hotkeys (#51): im Editor verdrängen sie CodeMirrors eigene Bindung,
// aus Dialogen/Eingabefeldern/Projektübersicht laufen sie nicht.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

// keybindings.js gebündelt als data:-Modul laden (client/ ist kein "type": "module").
const src = require('esbuild').buildSync({ entryPoints: [path.join(__dirname, '../client/src/keybindings.js')], bundle: true, format: 'esm', write: false }).outputFiles[0].text;
const load = () => import('data:text/javascript,' + encodeURIComponent(src));

// Minimal-DOM: Ziel kennt seine "Vorfahren" per Selektorliste.
const target = (...sel) => ({ closest: (q) => (q.split(',').some((s) => sel.includes(s.trim())) ? {} : null) });
const doc = ({ modal = false, dashboard = false } = {}) => ({
  querySelectorAll: () => [{ getClientRects: () => (modal ? [1] : []) }],
  getElementById: (id) => (id === 'main' ? { classList: { contains: (c) => c === 'hidden' && dashboard } } : null),
});
const key = (key, mods, tgt, defaultPrevented = false) => ({
  key, ctrlKey: mods.includes('ctrl'), altKey: mods.includes('alt'), shiftKey: mods.includes('shift'),
  metaKey: false, target: tgt, defaultPrevented,
});

test('Strg+Umschalt+K im Editor gilt als global → CodeMirror (deleteLine) läuft nicht', async () => {
  const { isGlobalCombo } = await load();
  assert.equal(isGlobalCombo(key('K', ['ctrl', 'shift'])), true);
  assert.equal(isGlobalCombo(key('Enter', ['ctrl'])), true);
  // Wortweises Markieren gehört dem Editor, nicht dem Tab-Wechsel.
  assert.equal(isGlobalCombo(key('ArrowRight', ['ctrl', 'shift'])), false);
  assert.equal(isGlobalCombo(key('PageDown', ['ctrl', 'alt'])), true);
});

test('globale Aktion: im Editor ja (trotz preventDefault), in Feldern/Dialogen/Übersicht nein', async () => {
  const { globalHotkeyAllowed } = await load();
  const ed = target('.cm-editor');
  assert.equal(globalHotkeyAllowed(key('k', ['ctrl', 'shift'], ed, true), 'toggleComments', doc()), true);
  assert.equal(globalHotkeyAllowed(key('Enter', ['ctrl'], target('textarea')), 'compile', doc()), false);
  assert.equal(globalHotkeyAllowed(key('f', ['ctrl'], target('input')), 'searchInFile', doc()), false);
  assert.equal(globalHotkeyAllowed(key('Enter', ['ctrl'], target(), true), 'compile', doc()), false);
  assert.equal(globalHotkeyAllowed(key('e', ['ctrl', 'shift'], target()), 'toggleErrors', doc({ modal: true })), false);
  assert.equal(globalHotkeyAllowed(key('f', ['ctrl'], target()), 'searchInFile', doc({ dashboard: true })), false);
  assert.equal(globalHotkeyAllowed(key('o', ['ctrl', 'shift'], target()), 'toggleAllProjects', doc({ dashboard: true })), true);
  // Verlaufsansicht blendet #main ebenso aus: Strg+Umschalt+H muss sie wieder schließen.
  assert.equal(globalHotkeyAllowed(key('h', ['ctrl', 'shift'], target()), 'toggleHistory', doc({ dashboard: true })), true);
  assert.equal(globalHotkeyAllowed(key('e', ['ctrl', 'shift'], target()), 'toggleErrors', doc()), true);
});

test('Zurücksetzen prüft Konflikte wie das Belegen (#292)', async () => {
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  const kb = await load();
  const [a, b] = Object.entries(kb.getEffectiveBindings()).filter(([, d]) => d.scope === 'global' && d.combos.length);
  const combo = a[1].combos[0];
  kb.setCombosForAction(a[0], ['ctrl+alt+9']);
  kb.setCombosForAction(b[0], [combo]); // Standard von a ist jetzt anderweitig vergeben

  const asked = [];
  await kb.resetAction(a[0], (c, label) => { asked.push([c, label]); return false; });
  assert.deepEqual(asked, [[combo, b[1].label]]);
  assert.deepEqual(kb.getEffectiveBindings()[a[0]].combos, ['ctrl+alt+9'], 'Abbruch ändert nichts');
  assert.deepEqual(kb.getEffectiveBindings()[b[0]].combos, [combo]);

  await kb.resetAction(a[0], () => true);
  assert.deepEqual(kb.getEffectiveBindings()[a[0]].combos, a[1].combos);
  assert.ok(!kb.getEffectiveBindings()[b[0]].combos.includes(combo), 'dort entfernt');
  delete globalThis.localStorage;
});

test('Hotkey-Dialog liegt über den Einstellungen (#292)', () => {
  const css = fs.readFileSync(path.join(__dirname, '../client/style.css'), 'utf8');
  assert.match(css, /\n#hotkey-settings\{ z-index: calc\(var\(--z-modal\) \+ 1\); \}/);
});

test('Editor-Aktion darf die Taste durchreichen (Strg+B im Vim-/Emacs-Modus)', async () => {
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  const kb = await load();
  let modal = false;
  kb.registerAction('bold', () => (modal ? false : undefined));
  assert.equal(kb.tryHandleEditorKey(key('b', ['ctrl'])), true);
  modal = true;
  assert.equal(kb.tryHandleEditorKey(key('b', ['ctrl'])), false);
});
