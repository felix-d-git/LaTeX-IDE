// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { selectAll, indentMore, indentLess } from '@codemirror/commands';
import { yUndo as undo, yRedo as redo } from './collab.js';
import { withPid } from './api.js';
import { startCompletion } from '@codemirror/autocomplete';
import { showMessage } from './dialogs.js';
import { openDropdown, closeDropdown, isDropdownOpenFor, anyDropdownOpen } from './dropdown.js';
import { insertAtCursor, wrapSelection, insertAtLineStart, insertLink, SNIPPETS } from './editorCommands.js';
import { t, tServer } from './i18n.js';

const SYMBOLS = ['α', 'β', 'π', '×', '±', '≈', '°', '§', '∞', '√'];

// Pandoc export runs server-side; fetch instead of navigating so errors
// (e.g. Pandoc missing) show as a message, not as a JSON page.
async function exportAs(format) {
  const res = await fetch(withPid(`/api/export?format=${format}`));
  if (!res.ok) return showMessage({ title: t('Export fehlgeschlagen'), text: tServer(String((await res.json().catch(() => ({}))).error || res.status)) });
  const name = decodeURIComponent((res.headers.get('Content-Disposition') || '').split("''")[1] || `export.${format}`);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await res.blob());
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Server meldet beim Login, ob Pandoc installiert ist (features.pandoc).
const noPandoc = () => (window.__features && window.__features.pandoc === false ? { disabled: true, title: t('Pandoc ist auf dem Server nicht installiert.') } : {});

// R2: eine Toolbar-Zeile — Home-Button (32x32, rund) plus sechs Menü-Toggles
// mit 12px Abstand. Menüs sind 240px breit, Zeilen 36px hoch (dropdown.js).
export function setupMenuBar(ctx) {
  const bar = document.getElementById('menubar');
  bar.innerHTML = '';

  const home = document.createElement('button');
  home.id = 'btn-home';
  home.type = 'button';
  home.setAttribute('aria-label', t('Alle Projekte'));
  home.title = t('Alle Projekte');
  home.innerHTML =
    '<img class="home-logo" src="/logo.svg" alt="" width="32" height="32">' +
    '<span class="home-icon"><svg class="ui-icon"><use href="#i-home"></use></svg></span>';
  home.addEventListener('click', () => ctx.onHome && ctx.onHome());
  bar.appendChild(home);

  const menusWrap = document.createElement('div');
  menusWrap.id = 'menubar-menus';
  bar.appendChild(menusWrap);

  const view = () => ctx.getView && ctx.getView();
  const withView = (fn) => () => {
    const v = view();
    if (v) fn(v);
  };

  const MENUS = [
    {
      id: 'file',
      label: t('Datei'),
      items: () => [
        { write: true, label: t('Neue Datei…'), icon: 'note-add', onClick: () => ctx.onNewFile && ctx.onNewFile() },
        { write: true, label: t('Neuer Ordner…'), icon: 'folder-add', onClick: () => ctx.onNewFolder && ctx.onNewFolder() },
        { write: true, label: t('Datei hochladen…'), icon: 'upload', onClick: () => ctx.onUploadFile && ctx.onUploadFile() },
        { label: t('Kopie erstellen'), onClick: () => ctx.onMakeCopy && ctx.onMakeCopy() },
        { type: 'divider' },
        { label: t('Versionsverlauf anzeigen'), icon: 'history', onClick: () => ctx.onShowHistory() },
        { label: t('Wörter zählen'), onClick: () => ctx.onWordCount && ctx.onWordCount() },
        { type: 'divider' },
        {
          label: t('Herunterladen'),
          icon: 'download',
          submenu: [
            { label: t('Quelltext herunterladen (.zip)'), onClick: () => window.location.assign(withPid('/api/download/zip')) },
            { label: t('Als PDF herunterladen'), onClick: () => downloadPdf(ctx) },
            { label: t('Als Word exportieren (.docx)'), onClick: () => exportAs('docx'), ...noPandoc() },
            { label: t('Als Markdown exportieren (.md)'), onClick: () => exportAs('md'), ...noPandoc() },
            { label: t('Als HTML exportieren (.html)'), onClick: () => exportAs('html'), ...noPandoc() },
          ],
        },
        { type: 'divider' },
        { label: t('Einstellungen'), icon: 'settings', onClick: () => ctx.onShowSettings() },
      ],
    },
    {
      id: 'edit',
      label: t('Bearbeiten'),
      items: () => [
        { label: t('Rückgängig'), icon: 'undo', shortcut: t('Strg+Z'), onClick: withView(undo) },
        { label: t('Wiederholen'), icon: 'redo', shortcut: t('Strg+Y'), onClick: withView(redo) },
        { type: 'divider' },
        { label: t('Suchen / Ersetzen'), icon: 'search', shortcut: t('Strg+F'), onClick: () => ctx.onFind() },
        {
          label: t('Im Projekt suchen'),
          shortcut: t('Strg+Umschalt+F'),
          onClick: () => ctx.onFindInProject && ctx.onFindInProject(),
        },
        { label: t('Alles auswählen'), shortcut: t('Strg+A'), onClick: withView(selectAll) },
      ],
    },
    {
      id: 'insert',
      label: t('Einfügen'),
      items: () => [
        { label: t('Formel'), icon: 'math', onClick: withView((v) => insertAtCursor(v, SNIPPETS.math)) },
        {
          label: t('Symbol'),
          submenu: SYMBOLS.map((s) => ({ label: s, onClick: withView((v) => insertAtCursor(v, s)) })),
        },
        { label: t('Abbildung'), icon: 'image', onClick: withView((v) => insertAtCursor(v, SNIPPETS.figure)) },
        { label: t('Tabelle'), icon: 'table', onClick: withView((v) => insertAtCursor(v, SNIPPETS.table)) },
        // Befehl einfügen und direkt die Key-Vorschläge (Labels/Bib-Keys) öffnen.
        { label: t('Zitat'), onClick: withView((v) => { insertAtCursor(v, '\\cite{}', { selectInner: 6 }); startCompletion(v); }) },
        { label: t('Link'), icon: 'link', onClick: () => insertLink(view()) },
        { label: t('Querverweis'), onClick: withView((v) => { insertAtCursor(v, '\\ref{}', { selectInner: 5 }); startCompletion(v); }) },
        { label: t('Kommentar'), icon: 'comment', onClick: () => ctx.onAddComment() },
        { type: 'divider' },
        { label: t('Zusammenfassung'), onClick: withView((v) => insertAtCursor(v, SNIPPETS.abstract)) },
        { label: t('Schlagwörter'), onClick: withView((v) => insertAtCursor(v, '\\keywords{}')) },
        { label: t('Titel'), onClick: withView((v) => insertAtCursor(v, '\\title{}')) },
      ],
    },
    {
      id: 'view',
      label: t('Ansicht'),
      items: () => [
        { type: 'header', label: t('Layout') },
        ...layoutItems(ctx),
        { type: 'divider' },
        { type: 'header', label: t('Editor-Einstellungen') },
        {
          label: t('Gliederung anzeigen'),
          checked: ctx.getOutlineVisible ? ctx.getOutlineVisible() : true,
          onClick: () => ctx.onToggleOutline && ctx.onToggleOutline(),
        },
        {
          label: t('Editor-Werkzeugleiste anzeigen'),
          checked: ctx.getToolbarVisible ? ctx.getToolbarVisible() : true,
          onClick: () => ctx.onToggleToolbar && ctx.onToggleToolbar(),
        },
        { type: 'divider' },
        { type: 'header', label: t('PDF-Vorschau') },
        {
          label: t('PDF-Zoom'),
          submenu: [
            { label: t('Vergrößern'), icon: 'zoom-in', onClick: () => ctx.onZoom(0.2) },
            { label: t('Verkleinern'), icon: 'zoom-out', onClick: () => ctx.onZoom(-0.2) },
          ],
        },
      ],
    },
    {
      id: 'format',
      label: t('Format'),
      items: () => [
        { label: t('Fett'), icon: 'bold', shortcut: t('Strg+B'), onClick: withView((v) => wrapSelection(v, '\\textbf{', '}')) },
        { label: t('Kursiv'), icon: 'italic', shortcut: t('Strg+I'), onClick: withView((v) => wrapSelection(v, '\\textit{', '}')) },
        { type: 'divider' },
        { label: t('Aufzählung'), icon: 'list-bullet', onClick: withView((v) => insertAtCursor(v, SNIPPETS.itemize)) },
        { label: t('Nummerierte Liste'), icon: 'list-number', onClick: withView((v) => insertAtCursor(v, SNIPPETS.enumerate)) },
        { type: 'divider' },
        { label: t('Einzug vergrößern'), onClick: withView(indentMore) },
        { label: t('Einzug verkleinern'), onClick: withView(indentLess) },
        { type: 'divider' },
        { type: 'header', label: t('Absatzformate') },
        { label: t('Abschnitt'), icon: 'heading', onClick: withView((v) => insertAtLineStart(v, '\\section{}')) },
        { label: t('Unterabschnitt'), onClick: withView((v) => insertAtLineStart(v, '\\subsection{}')) },
        { label: t('Unterunterabschnitt'), onClick: withView((v) => insertAtLineStart(v, '\\subsubsection{}')) },
        { label: t('Absatz'), onClick: withView((v) => insertAtLineStart(v, '\\paragraph{}')) },
      ],
    },
    {
      id: 'help',
      label: t('Hilfe'),
      items: () => [
        { label: t('Tastenkürzel'), onClick: () => ctx.onShowShortcuts() },
        { label: t('Hilfe & Einführung'), onClick: () => ctx.onShowHelp() },
        { type: 'divider' },
        // Neutrale LaTeX-Doku (kein Bezug auf fremde Marken im veröffentlichten Tool).
        { label: t('LaTeX-Dokumentation (Wikibooks) ↗'), onClick: () => window.open('https://en.wikibooks.org/wiki/LaTeX', '_blank', 'noopener') },
        // AGPL-3.0 §13: users of the hosted version must be able to get the source (/source -> SOURCE_URL).
        { label: t('Quellcode (AGPL-3.0-only)'), onClick: () => window.open('/source', '_blank', 'noopener') },
        { label: t('Lizenzen (AGPL & Dritte)'), onClick: () => window.open('/licenses', '_blank', 'noopener') },
        { label: t('Über LaTeX-IDE'), onClick: () => ctx.onShowAbout() },
      ],
    },
  ];

  for (const menu of MENUS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'menu-btn';
    btn.id = `menu-${menu.id}`;
    btn.textContent = menu.label;
    btn.setAttribute('aria-expanded', 'false');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isDropdownOpenFor(btn)) closeDropdown();
      else openDropdown(btn, menu.items());
    });
    // Klassisches Menubar-Verhalten: ist ein Menü offen, genügt Hover über
    // einen Nachbarn zum Umschalten (R2, Block 3).
    btn.addEventListener('mouseenter', () => {
      if (anyDropdownOpen() && !isDropdownOpenFor(btn)) openDropdown(btn, menu.items());
    });
    menusWrap.appendChild(btn);
  }

  return { closeAll: closeDropdown };
}

function downloadPdf(ctx) {
  if (ctx.onDownloadPdf) return ctx.onDownloadPdf(); // gleiche Logik wie der PDF-Knopf (Blob + Dateiname)
  const p = ctx.getPdfPath && ctx.getPdfPath();
  if (!p) return showMessage({ title: t('Kein PDF'), text: t('Noch kein PDF vorhanden - zuerst kompilieren.') });
  window.location.assign(withPid(`/api/pdf?path=${encodeURIComponent(p)}`));
}

function layoutItems(ctx) {
  const mode = ctx.getLayout ? ctx.getLayout() : 'split';
  const item = (label, value, shortcut) => ({
    label,
    shortcut,
    checked: mode === value,
    onClick: () => ctx.onLayout(value),
  });
  return [
    item(t('Geteilte Ansicht'), 'split'),
    item(t('Nur Editor'), 'editor-only'),
    item(t('Nur PDF'), 'pdf-only'),
    item(t('Fokusmodus'), 'focus'),
  ];
}

// R3: rechtsbündiges Layout-Dropdown am Kachel-Icon der Toolbar.
export function setupLayoutMenu(ctx) {
  const btn = document.getElementById('btn-layout');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isDropdownOpenFor(btn)) return closeDropdown();
    openDropdown(btn, [{ type: 'header', label: t('Layout') }, ...layoutItems(ctx)], { align: 'right' });
  });
}

// R3: rechtsbündiges Projekt-Dropdown am Projekttitel; dupliziert bewusst
// Teile des File-Menüs.
export function setupProjectMenu(ctx) {
  const btn = document.getElementById('active-project-label');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isDropdownOpenFor(btn)) return closeDropdown();
    const items = [
      { label: t('Als PDF herunterladen'), icon: 'download', onClick: () => downloadPdf(ctx) },
      { label: t('Quelltext herunterladen (.zip)'), onClick: () => window.location.assign(withPid('/api/download/zip')) },
      { type: 'divider' },
      { label: t('Kopie erstellen'), onClick: () => ctx.onMakeCopy && ctx.onMakeCopy() },
      { label: t('Wörter zählen'), onClick: () => ctx.onWordCount && ctx.onWordCount() },
      { type: 'divider' },
      { label: t('Alle Projekte'), icon: 'folder', onClick: () => ctx.onHome && ctx.onHome() },
    ];
    if (ctx.canOpenFolder && ctx.canOpenFolder()) {
      items.push({ label: t('Ordner öffnen…'), onClick: () => ctx.onOpenFolder && ctx.onOpenFolder() });
    }
    openDropdown(btn, items, { align: 'right' });
  });
}
