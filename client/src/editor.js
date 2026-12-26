// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { EditorView } from 'codemirror';
import { showView } from './mobileView.js';
import {
  lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor,
  rectangularSelection, crosshairCursor, highlightActiveLine,
} from '@codemirror/view';
import { foldGutter, indentOnInput, syntaxHighlighting, defaultHighlightStyle, bracketMatching, foldKeymap } from '@codemirror/language';
import { defaultKeymap } from '@codemirror/commands';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { closeBrackets, autocompletion, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { lintKeymap, linter, lintGutter, forceLinting, forEachDiagnostic } from '@codemirror/lint';
import { fixHint } from './fixHint.js';
import { latexSyntaxDiagnostics } from './latexLint.js';
import { oneDark } from '@codemirror/theme-one-dark';
import { vim } from '@replit/codemirror-vim';
import { emacs } from '@replit/codemirror-emacs';
import { grammarDiagnostics } from './languageTool.js';
import { ltMenuItems } from './ltLogic.js';
import { openDropdownAt } from './dropdown.js';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { reviewerReadOnly, codeCheckMarkers, bindModalUndo } from './editorCommands.js';
import { getSession, closeSession, listConflicts, conflictField, setConflictsEffect, yUndo, yRedo } from './collab.js';
import { EditorState, StateField, StateEffect, Prec, Compartment } from '@codemirror/state';
import { visualMode, refreshVisual, bumpVisualEpoch } from './visualEditor.js';
import { Decoration, keymap } from '@codemirror/view';
import { StreamLanguage } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { indentWithTab } from '@codemirror/commands';
import { acceptCompletion, nextSnippetField, hasNextSnippetField } from '@codemirror/autocomplete';
import { search, openSearchPanel } from '@codemirror/search';
import { commentField, setCommentsEffect } from './comments.js';
import { trackChanges } from './trackChanges.js';
import { tryHandleEditorKey, isGlobalCombo } from './keybindings.js';
import { latexCompletionSource } from './latexCompletions.js';
import { t, tServer } from './i18n.js';

bindModalUndo(yUndo, yRedo);

// CodeMirror's own texts (search bar, folding, screen reader messages), English in the library
const CM_PHRASES = {
  Find: t('Suchen'),
  Replace: t('Ersetzen'),
  next: t('weiter'),
  previous: t('zurück'),
  all: t('alle'),
  'match case': t('Groß-/Kleinschreibung'),
  regexp: t('Regex'),
  'by word': t('ganze Wörter'),
  replace: t('ersetzen'),
  'replace all': t('alle ersetzen'),
  close: t('schließen'),
  'current match': t('aktueller Treffer'),
  'on line': t('in Zeile'),
  'replaced match on line $': t('Treffer in Zeile $ ersetzt'),
  'replaced $ matches': t('$ Treffer ersetzt'),
  'Control character': t('Steuerzeichen'),
  Completions: t('Vorschläge'),
  'Folded lines': t('Eingeklappte Zeilen'),
  'Unfolded lines': t('Ausgeklappte Zeilen'),
  to: t('bis'),
  'folded code': t('eingeklappter Code'),
  unfold: t('ausklappen'),
  'Fold line': t('Zeile einklappen'),
  'Unfold line': t('Zeile ausklappen'),
  'Selection deleted': t('Auswahl gelöscht'),
};

const addFlash = StateEffect.define();
const clearFlash = StateEffect.define();

const flashField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(addFlash)) deco = deco.update({ add: e.value, sort: true });
      if (e.is(clearFlash)) deco = Decoration.none;
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const stexLanguage = StreamLanguage.define(stex);

// codemirror's basicSetup minus history(): undo/redo come from the Yjs
// UndoManager, which only reverts your own edits, never a collaborator's.
const basicSetup = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([
    ...closeBracketsKeymap,
    ...defaultKeymap,
    ...searchKeymap,
    ...yUndoManagerKeymap,
    ...foldKeymap,
    ...completionKeymap,
    ...lintKeymap,
  ]),
];

// Editorfläche: Monospace, Gutter im Systemgrau statt CodeMirrors eigenem
// Grau, "scroll past end" als 50vh Innenabstand unten.
const editorTheme = EditorView.theme(
  {
    '&': { fontSize: '12px', backgroundColor: 'var(--ui-surface)', color: 'var(--ui-text)' },
    '.cm-scroller': {
      lineHeight: 'var(--ui-editor-lh, 19.2px)',
      fontFamily: 'var(--ui-font-mono)',
    },
    '.cm-content': { padding: '4px 0 50vh' },
    '.cm-line': { padding: '0 2px 0 6px' },
    '.cm-gutters': {
      backgroundColor: 'var(--ui-gutter-bg)',
      color: 'var(--ui-gutter-fg)',
      border: 'none',
      fontSize: 'var(--ui-editor-fs, 12px)',
      lineHeight: 'var(--ui-editor-lh, 19.2px)',
    },
    '.cm-activeLine': { backgroundColor: 'var(--ui-active-line)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--ui-active-gutter)', minWidth: '20px' },
    '.cm-cursor, .cm-dropCursor': { borderLeftWidth: '1.8px', borderLeftColor: 'var(--ui-text)' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--ui-selection)',
    },
    '.cm-panels': { backgroundColor: 'var(--ui-surface-alt)', color: 'var(--ui-text)' },
    '.cm-tooltip': {
      border: '0',
      borderRadius: '4px',
      backgroundColor: 'var(--ui-surface)',
      boxShadow: 'var(--ui-shadow)',
    },
    '.cm-tooltip-autocomplete ul li[aria-selected]': {
      backgroundColor: 'var(--ui-accent-bg)',
      color: 'var(--ui-accent-fg)',
    },
  },
  { dark: false }
);

export function createEditorManager(container, { onCommentClick, getInitialComments, onTrackChangeClick, onDocChanged, onSelectionChanged, onDropImages, resolveImage, getPreamble }) {
  const tabs = new Map(); // path -> { state }
  const visualComp = new Compartment();
  const readOnlyComp = new Compartment();
  // Settings ▸ Editor/Appearance/Spelling (settingsDialog.js).
  const prefsComp = new Compartment();
  let prefs = { keybindings: 'none', autocomplete: true, closeBrackets: true, codeCheck: true, dark: false, grammar: false, lang: 'de', dictionary: [] };
  let compileEntries = []; // last compile: [{ file, line, message, level }]
  const prefsExt = () => [
    prefs.keybindings === 'vim' ? Prec.high(vim()) : prefs.keybindings === 'emacs' ? Prec.high(emacs()) : [],
    prefs.autocomplete ? autocompletion() : [],
    prefs.closeBrackets ? closeBrackets() : [],
    prefs.dark ? Prec.high(oneDark) : [],
    prefs.codeCheck || prefs.grammar ? [lintGutter({ markerFilter: codeCheckMarkers }), linter(lintSource, { delay: 1500 })] : [],
  ];
  let readOnly = false; // reviewer role: read + comment only
  const readOnlyExt = () => (readOnly ? reviewerReadOnly : []);
  let visualOn = false;
  try {
    visualOn = localStorage.getItem('editorMode') === 'visual';
  } catch {}
  const visualExt = () => (visualOn ? visualMode({ resolveImage: resolveImage || (() => null), getPreamble }) : []);
  const IMAGE_RE = /\.(png|jpe?g|pdf|eps)$/i;
  let activePath = null;

  const view = new EditorView({
    parent: container,
    state: emptyState(),
  });

  function emptyState() {
    return EditorState.create({
      doc: t('% Datei aus dem Dateibaum links öffnen…'),
      extensions: [editorTheme, EditorState.readOnly.of(true), EditorView.editable.of(false)], // placeholder is not a file
    });
  }

  // Text lives in the file's Y.Doc (collab.js); the editor state is a view on it.
  function buildState(path) {
    const session = getSession(path);
    const initialComments = getInitialComments ? getInitialComments(path) : [];
    return EditorState.create({
      doc: session.ytext.toString(),
      extensions: [
        basicSetup,
        yCollab(session.ytext, session.awareness, { undoManager: session.undoManager }),
        conflictField,
        editorTheme,
        // Suchen/Ersetzen-Leiste am unteren Rand des Editors (Strg+F), arbeitet
        // auf der gerade offenen Datei - die Projektsuche in der Rail sucht
        // dagegen dateiübergreifend und kann nicht ersetzen.
        search({ top: false }),
        EditorState.phrases.of(CM_PHRASES),
        // basicSetup's bundled completionKeymap only binds Enter to accept a
        // suggestion, not Tab - so this adds Tab-to-accept plus tab-stop
        // cycling through synced snippet fields (e.g. \begin{name}/\end{name}).
        // Chained explicitly in one command (rather than relying on merge
        // order between separate keymap.of() extensions) so behavior doesn't
        // depend on CM6's internal Prec.highest ordering of its own snippet
        // keymap: acceptCompletion/nextSnippetField each return false when
        // inapplicable, falling through to plain indentWithTab.
        Prec.highest(
          keymap.of([
            {
              key: 'Tab',
              run: (view) => acceptCompletion(view) || (hasNextSnippetField(view.state) && nextSnippetField(view)),
            },
          ])
        ),
        keymap.of([indentWithTab]),
        stexLanguage,
        stexLanguage.data.of({ autocomplete: latexCompletionSource }),
        flashField,
        commentField(initialComments),
        trackChanges(path),
        EditorView.domEventHandlers({
          mousedown(event) {
            const commentTarget = event.target.closest && event.target.closest('[data-comment-id]');
            if (commentTarget && onCommentClick) onCommentClick(commentTarget.dataset.commentId);
            const tcTarget = event.target.closest && event.target.closest('[data-tc-id]');
            if (tcTarget && onTrackChangeClick) onTrackChangeClick(tcTarget.dataset.tcId);
          },
          // Rechtsklick auf LanguageTool-Markierung → Vorschläge (#213); sonst normales Browsermenü.
          contextmenu(event, v) {
            const pos = v.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos == null) return false;
            const hits = [];
            forEachDiagnostic(v.state, (d, from, to) => { if (from <= pos && pos <= to) hits.push({ d, from, to }); });
            const items = ltMenuItems(hits, v);
            if (!items.length) return false;
            event.preventDefault();
            openDropdownAt(event.clientX, event.clientY, items, { className: 'context-menu' });
            return true;
          },
          // Bilder aus dem Explorer in den Editor ziehen → Upload + figure-Umgebung.
          dragover(event) {
            if (!onDropImages || !event.dataTransfer?.types.includes('Files')) return false;
            event.preventDefault();
            return true;
          },
          drop(event, v) {
            const files = [...(event.dataTransfer?.files || [])].filter((f) => IMAGE_RE.test(f.name));
            if (!onDropImages || !files.length) return false;
            event.preventDefault();
            // precise=false: liefert auch unterhalb der letzten Zeile eine Position statt null.
            const pos = v.posAtCoords({ x: event.clientX, y: event.clientY }, false);
            onDropImages(files, pos);
            return true;
          },
        }),
        visualComp.of(visualExt()),
        readOnlyComp.of(readOnlyExt()),
        prefsComp.of(prefsExt()),
        // Highest precedence so user-configured editor hotkeys win over
        // basicSetup's bundled default bindings (e.g. lintKeymap's own
        // Mod-Shift-m, defaultKeymap's Mod-Shift-k) when the two collide.
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event, editorView) {
              if (tryHandleEditorKey(event, editorView)) {
                event.preventDefault();
                event.stopPropagation();
                return true;
              }
              // Global gebundene Kombination: CM-Keymaps nicht laufen lassen
              // (sonst z. B. Mod-Enter = Leerzeile, Shift-Mod-k = Zeile
              // löschen), Event bubbelt aber weiter zum globalen Listener.
              if (isGlobalCombo(event)) {
                event.preventDefault();
                return true;
              }
              return false;
            },
          })
        ),
        EditorView.lineWrapping,
        // Ein getipptes "\" ist ein eigener Undo-Schritt, damit
        // Undo "\" und den folgenden Befehlsnamen getrennt zurücknimmt.
        EditorView.inputHandler.of((v, from, to, text) => {
          if (text === '\\') session.undoManager.stopCapturing();
          return false;
        }),
        EditorView.updateListener.of((update) => {
          // Cursorbewegung ohne Textänderung: nur die Gliederung mitführen
          // (R4 - genau eine Zeile trägt die Hervorhebung).
          if (update.selectionSet && onSelectionChanged) onSelectionChanged();
          if (!update.docChanged) return;
          onDocChanged && onDocChanged(path);
        }),
      ],
    });
  }

  // Requires an open collab session for path (collab.openSession).
  function openFile(path) {
    if (activePath && tabs.has(activePath)) {
      const tab = tabs.get(activePath);
      tab.state = view.state;
      tab.scroll = view.scrollDOM.scrollTop;
    }
    const session = getSession(path);
    const cached = tabs.get(path);
    // An inactive tab's state doesn't receive remote edits (the sync plugin
    // only runs in the view) - rebuild it if the shared text moved on.
    if (!cached || cached.state.doc.toString() !== session.ytext.toString()) {
      tabs.set(path, { state: buildState(path), scroll: cached ? cached.scroll : null });
    }
    activePath = path;
    view.setState(tabs.get(path).state);
    // setState resets the scroll position: restore it, else bring the cursor into view
    const saved = tabs.get(path).scroll;
    if (saved != null) requestAnimationFrame(() => (view.scrollDOM.scrollTop = saved));
    else view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'center' }) });
    refreshConflicts(path);
    view.focus();
  }

  function refreshConflicts(path) {
    if (path === activePath && getSession(path)) view.dispatch({ effects: setConflictsEffect.of(listConflicts(path)) });
  }

  function closeTab(path) {
    closeSession(path);
    tabs.delete(path);
    if (activePath === path) {
      activePath = null;
      view.setState(emptyState());
    }
  }

  function getActivePath() {
    return activePath;
  }

  function isOpen(path) {
    return tabs.has(path);
  }

  // Text changed outside the editor (search/replace, external tool): the
  // content itself arrives via Yjs, here we only flash the changed lines.
  function applyExternalChange(path, content, changedRanges) {
    if (path === activePath) setTimeout(() => flashRanges(changedRanges), 300);
  }

  function flashRanges(changedRanges) {
    if (!changedRanges || !changedRanges.length) return;
    const marks = [];
    const doc = view.state.doc;
    for (const r of changedRanges) {
      const fromLineNo = Math.min(r.fromLine + 1, doc.lines);
      const toLineNo = Math.min(Math.max(r.toLine, r.fromLine + 1), doc.lines);
      for (let ln = fromLineNo; ln <= toLineNo; ln++) {
        const line = doc.line(ln);
        marks.push(Decoration.line({ attributes: { class: 'flash-line' } }).range(line.from));
      }
    }
    if (marks.length) view.dispatch({ effects: addFlash.of(marks) });
    setTimeout(() => view.dispatch({ effects: clearFlash.of(null) }), 3000);
  }

  // Öffnet CodeMirrors Suchen/Ersetzen-Leiste unten im Editor (Strg+F,
  // Menü Edit > Find, Lupe in der Formatierungsleiste).
  function openSearch() {
    showView('code');
    openSearchPanel(view);
    const input = view.dom.querySelector('.cm-search input[name="search"]');
    if (input) {
      input.focus();
      input.select();
    }
  }

  // LanguageTool-Vorschläge (+ „Zum Wörterbuch“) der Treffer an Position pos, für das Kontextmenü (#213).
  function ltActionsAt(pos) {
    const out = [];
    forEachDiagnostic(view.state, (d, from, to) => {
      if (d.source === 'LanguageTool' && pos >= from && pos <= to) out.push(...(d.actions || []));
    });
    return out;
  }

  function getSelection() {
    const sel = view.state.selection.main;
    return { from: sel.from, to: sel.to, text: view.state.sliceDoc(sel.from, sel.to) };
  }

  // Gemeinsamer Sprung (SyncTeX, Outline, Fehlerliste, Kommentare): Ziel vertikal zentriert (#211).
  // Zweiter Scroll nach dem Layout, falls der Editor nach Datei-/Tab-Wechsel noch nicht vermessen war.
  function jumpToRange(from, to) {
    showView('code'); // vor focus(): ein unsichtbarer Editor nimmt keinen Fokus (#269)
    const center = () => view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'center' }) });
    view.dispatch({ selection: { anchor: from, head: to ?? from } });
    center();
    view.focus();
    requestAnimationFrame(center);
  }

  function jumpToLine(line) {
    const doc = view.state.doc;
    jumpToRange(doc.line(Math.min(Math.max(1, line), doc.lines)).from);
  }

  // Applied directly to the DOM (not baked into EditorState/extensions),
  // so one call affects every tab immediately - the view/container element
  // is shared across tabs, only its EditorState is swapped on tab switch.
  function setFontSettings({ fontSize, fontFamily, lineHeight }) {
    if (fontSize) {
      view.dom.style.fontSize = fontSize;
      view.dom.style.setProperty('--ui-editor-fs', fontSize);
    }
    if (lineHeight) view.dom.style.setProperty('--ui-editor-lh', lineHeight); // .cm-scroller/.cm-gutters read it
    const scroller = view.dom.querySelector('.cm-scroller');
    if (fontFamily && scroller) scroller.style.fontFamily = fontFamily;
  }

  // Code/Visual umschalten: aktive Ansicht + alle gecachten Tab-States.
  function setVisual(on) {
    visualOn = !!on;
    try {
      localStorage.setItem('editorMode', visualOn ? 'visual' : 'code');
    } catch {}
    reconfigureAll(visualComp.reconfigure(visualExt()));
  }

  // Active view + every cached tab state.
  function reconfigureAll(effects) {
    if (activePath) view.dispatch({ effects });
    for (const [p, tab] of tabs) if (p !== activePath) tab.state = tab.state.update({ effects }).state;
  }

  // Code-Check: Fehler/Warnungen des letzten Compiles als Gutter-Marken der
  // aktiven Datei (Zeile aus -file-line-error); dazu LanguageTool-Treffer.
  async function lintSource(v) {
    const path = activePath;
    const doc = v.state.doc;
    const out = [];
    if (prefs.codeCheck) {
      for (const e of compileEntries) {
        if (e.file !== path || !e.line) continue;
        const line = doc.line(Math.min(e.line, doc.lines));
        // Kontext wie im Fehlerpanel: TeX-Quellzeile bis zur Fehlerstelle, nicht die ganze Zeile
        const hint = fixHint(e.message, (e.raw || '').match(/^l\.\d+ (.*)$/m)?.[1]);
        out.push({ from: line.from, to: line.to, severity: e.level === 'error' ? 'error' : e.level === 'warning' ? 'warning' : 'info', message: tServer(e.message) + (hint ? '\n' + t`Vermutlicher Fix: ${hint}` : ''), source: 'LaTeX' });
      }
      // Live beim Tippen, ohne Kompilieren
      if (path && /\.(tex|ltx|sty|cls)$/i.test(path)) out.push(...latexSyntaxDiagnostics(doc.toString()));
    }
    if (prefs.grammar && path && /\.(tex|ltx|bib|md|txt)$/i.test(path)) {
      out.push(...grammarDiagnostics(doc.toString(), prefs, (word) => addDictionaryWord && addDictionaryWord(word), () => forceLinting(v)));
    }
    // Doc may have moved on while LanguageTool answered.
    return v.state.doc === doc ? out : out.filter((d) => d.to <= v.state.doc.length);
  }

  let addDictionaryWord = null;
  function setPrefs(next, { onAddWord } = {}) {
    prefs = { ...prefs, ...next };
    if (onAddWord) addDictionaryWord = onAddWord;
    reconfigureAll(prefsComp.reconfigure(prefsExt()));
  }

  function setCompileDiagnostics({ errors = [], warnings = [], infos = [] }) {
    compileEntries = [
      ...errors.map((e) => ({ ...e, level: 'error' })),
      ...warnings.map((e) => ({ ...e, level: 'warning' })),
      ...infos.map((e) => ({ ...e, level: 'info' })),
    ];
    if (activePath && (prefs.codeCheck || prefs.grammar)) forceLinting(view);
  }

  function setReadOnly(on) {
    readOnly = !!on;
    reconfigureAll(readOnlyComp.reconfigure(readOnlyExt()));
  }

  function isVisual() {
    return visualOn;
  }

  function setSpellcheck({ enabled, lang }) {
    view.contentDOM.spellcheck = !!enabled;
    if (lang) view.contentDOM.lang = lang;
  }

  function refreshCommentsForPath(path, list) {
    if (path === activePath) {
      view.dispatch({ effects: setCommentsEffect.of(list) });
    } else if (tabs.has(path)) {
      // Not the active tab: drop cached state so reopening reseeds decorations from disk.
      tabs.delete(path);
    }
  }

  return {
    openFile,
    setReadOnly,
    refreshConflicts,
    closeTab,
    getActivePath,
    isOpen,
    applyExternalChange,
    getSelection,
    ltActionsAt,
    openSearch,
    hasModalKeys: () => prefs.keybindings !== 'none',
    jumpToRange,
    jumpToLine,
    refreshCommentsForPath,
    setFontSettings,
    setSpellcheck,
    setVisual,
    isVisual,
    refreshVisual() {
      bumpVisualEpoch();
      if (visualOn) view.dispatch({ effects: refreshVisual.of(null) });
    },
    setPrefs,
    setCompileDiagnostics,
    view,
  };
}
