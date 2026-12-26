// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Gemeinsame Text-Einfüge-Helfer für Menüleiste (R2) und die neue
// Formatierungs-Toolbar über dem Editor (R5) — beide lösen dieselben
// Aktionen aus, deshalb liegen sie hier statt doppelt in beiden Modulen.
import { EditorSelection, EditorState } from '@codemirror/state';
import { ySyncAnnotation } from 'y-codemirror.next';
import { CodeMirror, Vim } from '@replit/codemirror-vim';
import { EmacsHandler } from '@replit/codemirror-emacs';
import { askText } from './dialogs.js';
import { t } from './i18n.js';

// Rollen ohne Schreibrecht: „Nur kommentieren“ und „Nur lesen“.
export const isReadOnlyRole = (role) => role === 'reviewer' || role === 'viewer';

// Editing/Reviewing je Projekt merken. Die Rolle hat Vorrang: Kommentierende ändern nichts.
const reviewKey = (projectId) => `lide-review-mode:${projectId}`;
export function storedReviewMode(projectId, role) {
  let v = null;
  try { v = localStorage.getItem(reviewKey(projectId)); } catch {}
  return !isReadOnlyRole(role) && v === 'reviewing' ? 'reviewing' : 'editing';
}
export function storeReviewMode(projectId, mode) {
  try { localStorage.setItem(reviewKey(projectId), mode); } catch {}
}

// Rollen „Nur kommentieren“ und „Nur lesen“: EditorState.readOnly sperrt nur Tippen, nicht
// view.dispatch (Toolbar, Menüs, Kontextmenü, Vorschlag annehmen) - der
// Filter lässt nur Änderungen von anderen (ySync) ins Dokument.
export const reviewerReadOnly = [
  EditorState.readOnly.of(true),
  EditorState.changeFilter.of((tr) => !!tr.annotation(ySyncAnnotation)),
];

// Vim und Emacs rufen sonst CodeMirrors history() auf, die hier fehlt (Rückgängig liegt beim Yjs-UndoManager).
export function bindModalUndo(undo, redo) {
  CodeMirror.commands.undo = (cm) => { undo(cm.cm6); };
  CodeMirror.commands.redo = (cm) => { redo(cm.cm6); };
  // :undo/:redo halten die ursprünglichen Funktionen fest, deshalb eigens neu definieren.
  Vim.defineEx('undo', 'u', (cm) => CodeMirror.commands.undo(cm));
  Vim.defineEx('redo', 'red', (cm) => CodeMirror.commands.redo(cm));
  EmacsHandler.bindKey('C-/|C-x u|S-C--|C-z', undo);
  EmacsHandler.bindKey('S-C-/|S-C-x u|C--|S-C-z', redo);
}

// Emacs M-y (yankRotate) nimmt im Paket das Eingefügte per CodeMirror-history() zurück, die hier fehlt;
// Yjs-Undo nähme kurz zuvor Getipptes mit. Deshalb genau den eingefügten Text markieren und ersetzen -
// steht er nicht mehr vor dem Cursor (z.B. von anderen geändert), passiert nichts.
const { yank, yankRotate } = EmacsHandler.commands;
// fehlen nur in Bundles ohne keepEmacsCommands (build.js)
if (yank) {
  const [emacsYank, emacsRotate] = [yank.exec, yankRotate.exec];
  function recordPaste(handler, run) {
    handler.onPaste = (text) => {
      handler.yanked = text;
      Object.getPrototypeOf(handler).onPaste.call(handler, text);
    };
    try {
      run(handler);
    } finally {
      delete handler.onPaste;
    }
  }
  yank.exec = (handler) => recordPaste(handler, emacsYank);
  yankRotate.exec = (handler) => {
    if (handler.$data.lastCommand !== 'yank') return;
    const { state } = handler.view;
    const { ranges, mainIndex } = state.selection;
    const lines = handler.yanked.split('\n'); // wie onPaste: eine Zeile je Cursor, wenn die Zahl passt
    const old = ranges.map((r, i) => {
      const text = ranges.length > 1 && lines.length === ranges.length ? lines[i] : handler.yanked;
      return { from: r.head - text.length, to: r.head, text };
    });
    if (old.some((o) => o.from < 0 || state.sliceDoc(o.from, o.to) !== o.text)) return;
    handler.view.dispatch({ selection: EditorSelection.create(old.map((o) => EditorSelection.range(o.from, o.to)), mainIndex) });
    recordPaste(handler, emacsRotate);
  };
}

const CURSOR = '${|}';

// Code-Check-Rand: LanguageTool-Treffer werden nur unterstrichen. markerFilter bekommt und liefert Listen.
export const codeCheckMarkers = (diagnostics) => diagnostics.filter((d) => d.source !== 'LanguageTool');

export function insertAtCursor(view, text, { selectInner } = {}) {
  if (view.state.readOnly) return;
  const marker = text.indexOf(CURSOR); // Snippets: Marker = Cursorposition
  if (marker >= 0) {
    selectInner = marker;
    text = text.replace(CURSOR, '');
  }
  const sel = view.state.selection.main;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: text },
    selection: { anchor: sel.from + (selectInner ?? text.length) },
  });
  view.focus();
}

// Sonderzeichen im Anzeigetext maskieren; wer selbst LaTeX tippt (Backslash), bekommt es unverändert.
export const linkText = (s) => (s.includes('\\') ? s : s.replace(/[&%$#_]/g, '\\$&').replace(/~/g, '\\textasciitilde{}').replace(/\^/g, '\\textasciicircum{}'));

export async function insertLink(view) {
  if (!view || view.state.readOnly) return;
  const url = await askText({ title: t('Link einfügen'), label: 'URL:', value: 'https://', okText: t('Weiter') });
  if (url === null) return;
  const label = await askText({ title: t('Link einfügen'), label: t('Anzeigetext:'), value: url, validate: () => '', okText: t('Einfügen') });
  if (label === null) return;
  insertAtCursor(view, `\\href{${url}}{${linkText(label || url)}}`); // Position erst jetzt lesen
}

export function wrapSelection(view, before, after) {
  if (view.state.readOnly) return;
  const sel = view.state.selection.main;
  const selected = view.state.sliceDoc(sel.from, sel.to);
  const insert = before + selected + after;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert },
    selection: selected
      ? { anchor: sel.from, head: sel.from + insert.length }
      : { anchor: sel.from + before.length },
  });
  view.focus();
}

const HEADING = /\\(part|chapter|(?:sub){0,2}section|(?:sub)?paragraph)(?=\*?\s*[[{])/;

// prefix endet auf "{}" (z. B. section{}): nicht leere Zeile wird umschlossen, leere bekommt den Cursor in die Klammern.
// Steht schon eine Gliederung in der Zeile, wird nur ihr Name getauscht (*, [Kurztitel] und Titel bleiben).
export function insertAtLineStart(view, prefix) {
  if (view.state.readOnly) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const old = HEADING.exec(line.text.replace(/(?<!\\)%.*/, ''));
  if (old) {
    const from = line.from + old.index;
    view.dispatch({ changes: { from, to: from + old[0].length, insert: prefix.slice(0, -2) } });
  } else if (!line.text.trim()) {
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: prefix },
      selection: { anchor: line.from + prefix.length - 1 },
    });
  } else {
    const lead = line.text.match(/^\s*/)[0].length;
    view.dispatch({
      changes: [
        { from: line.from + lead, insert: prefix.slice(0, -1) },
        { from: line.to, insert: '}' },
      ],
      selection: { anchor: line.to + prefix.length },
    });
  }
  view.focus();
}

export const SNIPPETS = {
  math: '$$\n${|}\n$$\n',
  figure:
    '\\begin{figure}[h]\n  \\centering\n  \\includegraphics[width=0.8\\textwidth]{${|}}\n  \\caption{}\n  \\label{fig:}\n\\end{figure}\n',
  table:
    '\\begin{table}[h]\n  \\centering\n  \\begin{tabular}{ll}\n    A & B \\\\\n  \\end{tabular}\n  \\caption{${|}}\n  \\label{tab:}\n\\end{table}\n',
  itemize: '\\begin{itemize}\n  \\item ${|}\n\\end{itemize}\n',
  enumerate: '\\begin{enumerate}\n  \\item ${|}\n\\end{enumerate}\n',
  abstract: '\\begin{abstract}\n${|}\n\\end{abstract}\n',
};
