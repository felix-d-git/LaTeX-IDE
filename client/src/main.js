// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { t, tServer, locale } from './i18n.js'; // first: translates index.html
import { clearPdfThumbs } from './visualEditor.js';
import { api, authApi, adminApi, shareApi, setProjectId, getProjectId, withPid } from './api.js';
import { setupAuthView } from './authView.js';
import { connectWs, wsSubscribe } from './wsClient.js';
import { renderTree, resetTreeSelection, treeRenamed } from './fileTree.js';
import { createEditorManager } from './editor.js';
import {
  configureCollab, setCollabUser, setCollabProject, openSession, closeAllSessions, openTexts, listConflicts, prewarm, trackPosition, unsavedTexts, reconnectSessions,
} from './collab.js';
import { offerText, editorClipboard } from './clipboard.js';
import { createPdfViewer } from './pdfViewer.js';
import { setupSearchPanel } from './searchPanel.js';
import { setupProjectDialog } from './projectDialog.js';
import { setupProjectsView } from './projectsView.js';
import { createCommentsManager } from './comments.js';
import { setupCommentsPanel } from './commentsPanel.js';
import { createPreviewManager, fileKind } from './previewManager.js';
import { setupSyncTex } from './syncTex.js';
import { setupErrorPanel } from './errorPanel.js';
import { setupAiPanel } from './aiPanel.js';
import { setupHotkeySettings, setupShortcutsReference } from './hotkeySettings.js';
import { setupShareDialog } from './shareDialog.js';
import { setupHistoryView } from './historyView.js';
import { setupMenuBar, setupLayoutMenu, setupProjectMenu } from './menuBar.js';
import { setupSettingsDialog } from './settingsDialog.js';
import { setupAdminDialog, setupProfileDialog } from './profileDialog.js';
import { setupHelpDialog } from './helpDialog.js';
import { setupNewFileDialog, setupNewFolderDialog } from './newFileDialog.js';
import { setupWordCountDialog } from './wordCountDialog.js';
import { setupReviewPanel } from './reviewPanel.js';
import { setReviewingMode } from './trackChanges.js';
import { registerAction, initGlobalHotkeys } from './keybindings.js';
import { setupRail } from './rail.js';
import { showView, setupMobileView } from './mobileView.js';
import { setupResizers } from './resizers.js';
import { setupOutline } from './outline.js';
import { setupEditorToolbar, visibleView } from './editorToolbar.js';
import { isReadOnlyRole, storedReviewMode, storeReviewMode, wrapSelection } from './editorCommands.js';
import { openDropdown, openDropdownAt, closeDropdown, isDropdownOpenFor } from './dropdown.js';
import { setupModals } from './modals.js';
import { askConfirm, askText, once, setMessageFilter, showMessage } from './dialogs.js';
import { setupPdfSearch } from './pdfSearch.js';
import { parsePage } from './pdfZoom.js';
import { offlineBanner } from './offlineBanner.js';
import { isOfflineNoise } from './offlineNoise.js';

let isDesktop = false; // set once /api/desktop/info answers

const els = {
  activeProjectLabel: document.querySelector('#active-project-label .project-name'),
  projectButton: document.getElementById('active-project-label'),
  fileTree: document.getElementById('file-tree'),
  tabbar: document.getElementById('tabbar'),
  editorContainer: document.getElementById('editor-container'),
  previewContainer: document.getElementById('preview-container'),
  compileBtn: document.getElementById('btn-compile'),
  compileOptionsBtn: document.getElementById('btn-compile-options'),
  pdfContainer: document.getElementById('pdf-container'),
  pdfLogView: document.getElementById('pdf-log-view'),
  downloadPdfBtn: document.getElementById('btn-download-pdf'),
};

const authView = setupAuthView({ onAuthenticated: () => location.reload() });

// Everything the app does lives inside startApp(), only entered once
// /api/auth/me confirms a live session - showing the login/register screen
// otherwise instead of letting the rest of this file run against a
// logged-out session (every API call would just 401).
// Share link (?join=<token>) must survive login/registration.
const joinToken = new URLSearchParams(location.search).get('join');
if (joinToken) {
  try {
    sessionStorage.setItem('latex-ide-join', joinToken);
  } catch {}
  history.replaceState({}, '', location.pathname);
}

(async function boot() {
  let currentUser;
  try {
    const me = await authApi.me();
    currentUser = me.user;
    window.__features = me.features || {};
  } catch (e) {
    // Desktop app without a (valid) token: log in via the server's web UI.
    if (e.data && e.data.desktopLogin) return location.replace('/desktop/login');
    authView.show();
    return;
  }
  if (authView.showPasswordChange(currentUser)) return;
  if (authView.showDesktopConnect(currentUser)) return;
  authView.hide();
  await startApp(currentUser);
})();

async function startApp(currentUser) {

let currentTree = null;
let mainFile = null;
let mainPreamble = '';
let activeProjectRoot = '';
let aiPanel = null; // KI-Chat (#125), nach dem Einstellungsdialog erzeugt
let commentsPanel = null; // set once setupCommentsPanel runs (needs editorMgr first)
let reviewPanel = null; // set once setupReviewPanel runs (needs editorMgr first)
let syncTex = null; // set once setupSyncTex runs (needs pdfViewer first)
let outline = null; // set once setupOutline runs (needs editorMgr first)
let openOrder = []; // ordered list of open tab paths, text and preview tabs interleaved
let activePaneKind = 'text'; // 'text' | 'preview' - which of the two panes is currently shown

const commentsManager = createCommentsManager({ canAnchor: () => myRole !== 'viewer' });

const editorMgr = createEditorManager(els.editorContainer, {
  getInitialComments: (path) => commentsManager.getForFile(path),
  onCommentClick: (id) => commentsPanel && commentsPanel.highlightComment(id),
  onTrackChangeClick: (id) => reviewPanel && reviewPanel.highlight(id),
  onDocChanged: () => {
    scheduleReviewRender();
    commentsPanel?.docChanged();
    scheduleOutlineRefresh();
    schedulePdfStatus();
  },
  onSelectionChanged: () => scheduleOutlineRefresh(),
  onDropImages: (files, pos) => insertDroppedImages(files, pos),
  resolveImage: (rawPath, paths) => resolveImagePath(rawPath, paths),
  getPreamble: () => mainPreamble,
});

const dirOf = (p) => (p && p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

function treeFiles() {
  const out = new Set();
  const walk = (nodes) => {
    for (const n of nodes || []) n.type === 'dir' ? walk(n.children) : out.add(n.path);
  };
  walk(currentTree);
  return out;
}

// \includegraphics-Pfad → Projektdatei; LaTeX sucht relativ zur Hauptdatei,
// Endung darf fehlen, \graphicspath-Einträge gelten als weitere Präfixe.
function resolveImagePath(rawPath, paths = []) {
  const files = treeFiles();
  const bases = [dirOf(mainFile), dirOf(editorMgr.getActivePath())];
  for (const base of bases) {
    for (const prefix of ['', ...paths]) {
      const parts = [];
      for (const seg of `${base}/${prefix}/${rawPath}`.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') parts.pop();
        else parts.push(seg);
      }
      const p = parts.join('/');
      for (const ext of ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps']) if (files.has(p + ext)) return p + ext;
    }
  }
  return null;
}

// Präambel der Hauptdatei für den Visual-Modus: \newcommand und \graphicspath gelten auch in Kapiteldateien.
// ponytail: nur beim Laden des Baums gelesen, \input-Präambeln bleiben außen vor.
async function refreshVisualContext() {
  const file = mainFile;
  let content = '';
  try {
    if (file) content = (await api.getFile(file)).content || '';
  } catch {}
  if (file !== mainFile) return;
  mainPreamble = content.split('\\begin{document}')[0];
  editorMgr.refreshVisual();
}

function relativeTo(fromDir, target) {
  const a = fromDir ? fromDir.split('/') : [];
  const b = target.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
}

// Bild in den Editor gezogen: nach <Ordner der Datei>/Bilder hochladen und
// eine komplette figure-Umgebung an der Drop-Stelle einfügen.
async function insertDroppedImages(files, pos) {
  const path = editorMgr.getActivePath();
  if (!path) return;
  const where = trackPosition(path, pos); // the upload takes a while - edits meanwhile shift the drop point
  const dir = dirOf(path) ? `${dirOf(path)}/Bilder` : 'Bilder';
  const blocks = [];
  try {
    for (const file of files) {
      const name = file.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]/g, '-');
      const { path: saved } = await api.uploadFile(dir, name, await readFileAsBase64(file));
      const rel = relativeTo(dirOf(mainFile), saved.replace(/\\/g, '/'));
      const stem = rel.split('/').pop().replace(/\.[^.]+$/, '');
      blocks.push(
        `\\begin{figure}[h]\n  \\centering\n  \\includegraphics[width=0.8\\textwidth]{${rel}}\n  \\caption{}\n  \\label{fig:${stem}}\n\\end{figure}\n`
      );
    }
  } catch (e) {
    notify(t`Fehler beim Hochladen: ${e.message}`);
  }
  await loadTree();
  if (!blocks.length || editorMgr.getActivePath() !== path) return;
  const view = editorMgr.view;
  const line = view.state.doc.lineAt(Math.min(where() ?? pos, view.state.doc.length));
  const empty = !line.text.trim();
  const at = empty ? line.from : line.to;
  const insert = (empty ? '' : '\n') + blocks.join('\n');
  const caret = at + insert.indexOf('\\caption{') + '\\caption{'.length;
  view.dispatch({ changes: { from: at, to: empty ? line.to : at, insert }, selection: { anchor: caret }, scrollIntoView: true });
  view.focus();
}

const notify = (text, title = t('Fehler')) => showMessage({ title, text });

const previewMgr = createPreviewManager(els.previewContainer);

const pdfViewer = createPdfViewer(
  els.pdfContainer,
  {
    zoomLabel: document.getElementById('pdf-zoom-level'),
    pageLabel: document.getElementById('pdf-page-label'),
    pageInput: document.getElementById('pdf-page-input'),
  },
  {
    onPdfDoubleClick: (page, x, y) => syncTex && syncTex.handlePdfDoubleClick(page, x, y),
    onChange: () => pdfSearch.refresh(),
  }
);
const pdfSearch = setupPdfSearch(pdfViewer);

// --- PDF-Toolbar (R6) ---------------------------------------------------

document.getElementById('pdf-zoom-in').addEventListener('click', () => pdfViewer.zoom(0.2));
document.getElementById('pdf-zoom-out').addEventListener('click', () => pdfViewer.zoom(-0.2));
document.getElementById('pdf-prev').addEventListener('click', () => pdfViewer.goToPage(pdfViewer.getCurrentPage() - 1));
document.getElementById('pdf-next').addEventListener('click', () => pdfViewer.goToPage(pdfViewer.getCurrentPage() + 1));

const pageInput = document.getElementById('pdf-page-input');
pageInput.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const n = parsePage(pageInput.value, pdfViewer.getPageCount());
  if (n) pdfViewer.goToPage(n);
  pageInput.blur();
});
// Ungültiges oder nicht bestätigtes bleibt nicht stehen (#294).
pageInput.addEventListener('blur', () => {
  pageInput.value = pdfViewer.getPageCount() ? String(pdfViewer.getCurrentPage()) : '';
});

const zoomBtn = document.getElementById('pdf-zoom-level');
const ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2];
zoomBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (isDropdownOpenFor(zoomBtn)) return closeDropdown();
  const mode = pdfViewer.getZoomMode();
  const items = [
    { label: t('An Breite anpassen'), checked: mode === 'fit-width', onClick: () => pdfViewer.setZoom('fit-width') },
    { label: t('Ganze Seite'), checked: mode === 'fit-page', onClick: () => pdfViewer.setZoom('fit-page') },
    { type: 'divider' },
    ...ZOOM_LEVELS.map((z) => ({
      label: `${Math.round(z * 100)}%`,
      checked: mode === z,
      onClick: () => pdfViewer.setZoom(z),
    })),
  ];
  openDropdown(zoomBtn, items, { align: 'right' });
});

// --- Layout -------------------------------------------------------------

const LAYOUT_STORAGE_KEY = 'latex-ide-layout-mode';
const appEl = document.getElementById('app');
let layoutMode = 'split';

function applyLayout(mode) {
  layoutMode = mode || 'split';
  appEl.classList.remove('layout-editor-only', 'layout-pdf-only', 'layout-focus');
  if (layoutMode !== 'split') appEl.classList.add('layout-' + layoutMode);
  localStorage.setItem(LAYOUT_STORAGE_KEY, layoutMode);
}

applyLayout(localStorage.getItem(LAYOUT_STORAGE_KEY) || 'split');

const rail = setupRail();
setupMobileView(rail);
setupResizers();

function showPane(kind) {
  activePaneKind = kind;
  els.editorContainer.classList.toggle('hidden', kind !== 'text');
  els.previewContainer.classList.toggle('hidden', kind !== 'preview');
  // style statt .hidden: die Klasse merkt sich, ob der Nutzer die Leiste ausgeblendet hat
  document.getElementById('editor-toolbar').style.display = kind === 'text' ? '' : 'none';
}

const getVisibleView = () => visibleView(activePaneKind, editorMgr.view);
const addComment = () => getVisibleView() && commentsPanel.triggerAddComment();

function getActiveOpenPath() {
  return activePaneKind === 'text' ? editorMgr.getActivePath() : previewMgr.getActivePath();
}

// --- Datei-Tabs (R5) ----------------------------------------------------

function tabIconFor(path) {
  return /\.(png|jpe?g|gif|bmp|svg|webp)$/i.test(path) ? 'image' : 'file';
}

function renderTabbar() {
  els.tabbar.innerHTML = '';
  for (const path of openOrder) {
    const paneKind = editorMgr.isOpen(path) ? 'text' : 'preview';
    const isActive = getActiveOpenPath() === path;

    const tab = document.createElement('div');
    tab.className = 'tab' + (isActive ? ' active' : '');

    const content = document.createElement('div');
    content.className = 'tab-content';

    const icon = document.createElement('span');
    icon.className = 'tab-icon';
    icon.innerHTML = `<svg class="ui-icon"><use href="#i-${tabIconFor(path)}"></use></svg>`;
    content.appendChild(icon);

    const label = document.createElement('span');
    label.className = 'tab-label';
    label.textContent = path.split('/').pop();
    content.appendChild(label);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.title = t('Tab schließen');
    close.innerHTML = '<svg class="ui-icon"><use href="#i-close"></use></svg>';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTabs([path]);
    });
    content.appendChild(close);

    tab.appendChild(content);
    tab.addEventListener('click', () => openFile(path));
    els.tabbar.appendChild(tab);
  }
}

function closeActiveTab() {
  const path = getActiveOpenPath();
  if (!path) return;
  closeTabs([path]);
}

// Closes tabs; if the active one is among them the neighbour takes over (else the view is cleared).
function closeTabs(paths) {
  const active = getActiveOpenPath();
  const idx = active ? openOrder.indexOf(active) : -1;
  for (const p of paths) closeAnyTab(p);
  openOrder = openOrder.filter((p) => !paths.includes(p));
  renderTabbar();
  if (!active || !paths.includes(active)) return;
  const next = openOrder[Math.min(idx, openOrder.length - 1)];
  if (next) openFile(next, undefined, { keepView: true });
  else {
    refreshTreeHighlight();
    if (outline) outline.render();
  }
}

// Text files that are not UTF-8 sit in the preview pane, so close in both.
function closeAnyTab(path) {
  editorMgr.closeTab(path);
  previewMgr.closeTab(path);
}

function cycleTab(delta) {
  if (openOrder.length === 0) return;
  const current = getActiveOpenPath();
  const idx = current ? openOrder.indexOf(current) : -1;
  const nextIdx = ((idx === -1 ? 0 : idx) + delta + openOrder.length) % openOrder.length;
  openFile(openOrder[nextIdx]);
}

let reviewTimer = null;
function scheduleReviewRender() {
  clearTimeout(reviewTimer);
  reviewTimer = setTimeout(() => reviewPanel && reviewPanel.isOpen() && reviewPanel.render(), 300);
}

let outlineTimer = null;
function scheduleOutlineRefresh() {
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(() => outline && outline.render(), 400);
}

let openSeq = 0;
// keepView: Neuöffnen ohne Nutzeraktion (Umbenennen, Tab zu, Server-Reset) lässt die Ansicht (#269) und den Tastaturfokus im Dateibaum (#268) stehen.
async function openFile(path, line, { keepView = false } = {}) {
  if (!keepView) showView('code');
  const my = ++openSeq; // a slow earlier open must not override a later one
  const kind = fileKind(path);
  if (!openOrder.includes(path)) openOrder.push(path);

  if (kind === 'text') {
    const pid = currentProjectId;
    try {
      await openSession(path);
    } catch (e) {
      if (pid !== currentProjectId) return; // Projekt gewechselt: Fehler gehört zum alten
      if (e.status === 415) return openLegacyFile(path, e.data && e.data.error);
      openOrder = openOrder.filter((p) => p !== path);
      renderTabbar();
      notify(t`Datei kann nicht geöffnet werden: ${path}\n${e.message}`);
      return;
    }
    if (my !== openSeq || !openOrder.includes(path)) return; // superseded or tab closed meanwhile
    const treeRow = keepView && els.fileTree.contains(document.activeElement) ? document.activeElement : null;
    editorMgr.openFile(path);
    treeRow?.focus();
    showPane('text');
  } else {
    previewMgr.openFile(path, kind);
    showPane('preview');
  }

  renderTabbar();
  refreshTreeHighlight();
  if (outline) outline.render();
  if (commentsPanel && commentsPanel.isOpen()) commentsPanel.renderList();
  if (line && kind === 'text') {
    editorMgr.jumpToLine(line);
    if (outline) outline.render();
  }
}

// Latin-1 etc.: read-only view; converting snapshots first (history) and then opens the editor.
async function openLegacyFile(path, message) {
  let file;
  try {
    file = await api.getFile(path);
  } catch (e) {
    openOrder = openOrder.filter((p) => p !== path);
    renderTabbar();
    notify(t`Datei kann nicht geöffnet werden: ${path}\n${e.message}`);
    return;
  }
  editorMgr.closeTab(path);
  previewMgr.openFile(path, 'legacy', {
    message: message ? tServer(message) : t('Datei ist nicht UTF-8-kodiert.'),
    content: file.content,
    onConvert: async () => {
      try {
        await api.convertUtf8(path);
      } catch (e) {
        notify(t`Umwandeln fehlgeschlagen: ${e.message}`);
        return;
      }
      previewMgr.closeTab(path);
      openFile(path);
    },
  });
  showPane('preview');
  renderTabbar();
  refreshTreeHighlight();
  if (outline) outline.render();
}

// `to` given (rename/move): tabs follow to the new path; otherwise (delete) they close.
function closeTabsUnder(relPath, to) {
  const affected = openOrder.filter((p) => p === relPath || p.startsWith(relPath + '/'));
  if (to == null) return closeTabs(affected);
  const active = getActiveOpenPath();
  const remap = (p) => to + p.slice(relPath.length);
  for (const p of affected) closeAnyTab(p);
  openOrder = openOrder.map((p) => (affected.includes(p) ? remap(p) : p));
  renderTabbar();
  if (active && affected.includes(active)) openFile(remap(active), undefined, { keepView: true });
}

function createTreeFolder(parentPath) {
  newFolderDialog.show(parentPath);
}

function createTreeFile(parentPath) {
  newFileDialog.show(parentPath);
}

// Nach jeder Rückfrage: Gehört sie noch zu diesem Projekt? Sonst träfe die Aktion gleichnamige Pfade im neuen.
async function renameTreeNode(relPath, isDir, currentName) {
  const pid = currentProjectId;
  const newName = await askText({ title: t('Umbenennen'), label: t('Neuer Name:'), value: currentName, okText: t('Umbenennen') });
  if (!newName || newName === currentName || pid !== currentProjectId) return;
  try {
    await api.renamePath(relPath, newName);
    const to = (relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/') + 1) : '') + newName;
    treeRenamed(els.fileTree, relPath, to);
    await loadTree();
    closeTabsUnder(relPath, to);
  } catch (e) {
    notify(t`Fehler beim Umbenennen: ${e.message}`);
  }
}

const deleteTreeNode = once(async (relPath, isDir) => {
  const pid = currentProjectId;
  const text = isDir ? t`Den Ordner (inkl. Inhalt) "${relPath}" wirklich löschen?` : t`Die Datei "${relPath}" wirklich löschen?`;
  const ok = await askConfirm({ title: t('Löschen'), text, okText: t('Löschen'), danger: true });
  if (!ok || pid !== currentProjectId) return;
  try {
    await api.deletePath(relPath);
    closeTabsUnder(relPath);
    await loadTree();
  } catch (e) {
    notify(t`Fehler beim Löschen: ${e.message}`);
  }
});

const deleteTreeNodes = once(async (paths) => {
  const pid = currentProjectId;
  const names = paths.length > 15 ? [...paths.slice(0, 15), t`… und ${paths.length - 15} weitere`] : paths;
  const ok = await askConfirm({ title: t('Löschen'), text: t`${paths.length} Einträge (Ordner inkl. Inhalt) wirklich löschen?\n\n${names.join('\n')}`, okText: t('Löschen'), danger: true });
  if (!ok || pid !== currentProjectId) return false;
  try {
    for (const p of paths) {
      await api.deletePath(p);
      closeTabsUnder(p);
    }
  } catch (e) {
    notify(t`Fehler beim Löschen: ${e.message}`);
  }
  await loadTree();
  return true;
});

const moveTreeNode = once(async (sourcePath, targetDir) => {
  const pid = currentProjectId;
  try {
    let result = await api.movePath(sourcePath, targetDir, false);
    if (result.conflict) {
      const name = sourcePath.split('/').pop();
      const question = result.isDir
        ? t`Der Ordner "${name}" existiert bereits im Zielordner und wird vollständig ersetzt. Sein bisheriger Inhalt bleibt 30 Tage im Papierkorb des Projekts auf dem Server. Ersetzen?`
        : t`"${name}" existiert bereits im Zielordner. Überschreiben?`;
      const ok = await askConfirm({ title: t('Ersetzen'), text: question, okText: result.isDir ? t('Ersetzen') : t('Überschreiben'), danger: true });
      if (!ok || pid !== currentProjectId) return false;
      result = await api.movePath(sourcePath, targetDir, true);
    }
    await loadTree();
    closeTabsUnder(sourcePath, (targetDir ? targetDir.replace(/\/$/, '') + '/' : '') + sourcePath.split('/').pop());
    return true;
  } catch (e) {
    notify(t`Fehler beim Verschieben: ${e.message}`);
    return false;
  }
});

const copyTreeNode = once(async (sourcePath, targetDir) => {
  try {
    await api.copyPath(sourcePath, targetDir);
    await loadTree();
  } catch (e) {
    notify(t`Fehler beim Kopieren: ${e.message}`);
  }
});

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Gleichnamige Datei schon da → Dialog „Überschreiben/Überspringen" (Escape = überspringen).
// Resolves to { overwrite, all }.
function askUploadConflict(name, more) {
  const box = document.getElementById('upload-conflict');
  const all = document.getElementById('upload-conflict-all');
  document.getElementById('upload-conflict-name').textContent = name;
  document.getElementById('upload-conflict-all-row').classList.toggle('hidden', !more);
  all.checked = false;
  box.classList.remove('hidden');
  return new Promise((resolve) => {
    const done = (overwrite) => {
      box.classList.add('hidden');
      for (const [id, fn] of handlers) document.getElementById(id).removeEventListener('click', fn);
      resolve({ overwrite, all: all.checked });
    };
    const handlers = [
      ['btn-upload-overwrite', () => done(true)],
      ['btn-upload-skip', () => done(false)],
      ['btn-upload-conflict-close', () => done(false)],
    ];
    for (const [id, fn] of handlers) document.getElementById(id).addEventListener('click', fn);
  });
}

async function uploadDroppedFiles(targetDir, entries) {
  const existing = treeFiles();
  let decideAll = null; // true/false, sobald „für alle" angehakt wurde
  try {
    for (let i = 0; i < entries.length; i++) {
      const { relPath, file } = entries[i];
      const slash = relPath.lastIndexOf('/');
      const subDir = slash === -1 ? '' : relPath.slice(0, slash);
      const name = slash === -1 ? relPath : relPath.slice(slash + 1);
      const dir = targetDir && subDir ? `${targetDir}/${subDir}` : targetDir || subDir;
      let overwrite = false;
      if (existing.has(dir ? `${dir}/${name}` : name)) {
        if (decideAll === null) {
          const ans = await askUploadConflict(name, i < entries.length - 1);
          overwrite = ans.overwrite;
          if (ans.all) decideAll = ans.overwrite;
        } else overwrite = decideAll;
        if (!overwrite) continue;
      }
      await api.uploadFile(dir, name, await readFileAsBase64(file), overwrite);
    }
    await loadTree();
  } catch (e) {
    notify(t`Fehler beim Hochladen: ${e.message}`);
  }
}

function refreshTreeHighlight() {
  if (!currentTree) return;
  renderTree(els.fileTree, currentTree, {
    activePath: getActiveOpenPath(),
    mainFile,
    onOpen: openFile,
    onSetMain: setMainFile,
    onCreateFolder: createTreeFolder,
    onCreateFile: createTreeFile,
    onRename: renameTreeNode,
    onDelete: deleteTreeNode,
    onDeleteMany: deleteTreeNodes,
    onMove: moveTreeNode,
    onCopy: copyTreeNode,
    onUploadFiles: uploadDroppedFiles,
    onUploadHere: (dir) => newFileDialog.show(dir, 'upload'),
  });
}

async function setMainFile(path) {
  try {
    await api.setMainFile(path);
  } catch (e) {
    notify(t`Hauptdatei nicht geändert: ${e.message}`);
    return;
  }
  mainFile = path;
  refreshTreeHighlight();
  refreshVisualContext();
}

// #293: der Server sagt, ob es ein PDF gibt und ob Quelldateien neuer sind.
// load: beim Öffnen/Neuladen eines Projekts das vorhandene PDF anzeigen.
let staleTimer = null;
function setPdfStale(stale) {
  document.getElementById('pdf-stale').classList.toggle('hidden', !stale);
}
async function refreshPdfStatus(load) {
  const pid = getProjectId();
  const s = await api.pdfStatus();
  if (!s || pid !== getProjectId()) return s;
  if (load && s.path && !pdfViewer.getCurrentPath()) pdfViewer.load(s.path);
  setPdfStale(s.stale);
  return s;
}
function schedulePdfStatus() {
  clearTimeout(staleTimer);
  staleTimer = setTimeout(refreshPdfStatus, 1500); // Server speichert Eingaben nach 500 ms
}
// Änderungen anderer in nicht geöffneten Dateien meldet niemand -> nachfragen, aber nur solange
// jemand aktiv ist, damit ein liegengelassener Tab die Sitzung nicht am Leben hält.
let lastInput = Date.now();
for (const type of ['pointerdown', 'keydown', 'focus']) window.addEventListener(type, () => { lastInput = Date.now(); });
setInterval(() => {
  if (currentProjectId && !document.hidden && Date.now() - lastInput < 5 * 60000) refreshPdfStatus();
}, 10000);

let currentProjectId = null;
let treeSeq = 0;
async function loadTree() {
  const seq = ++treeSeq;
  const { tree, mainFile: mf, projectId } = await api.getTree();
  // A slower, older answer (e.g. old project, requested before an open) must not undo a newer one.
  if (seq !== treeSeq) return;
  const opened = projectId !== currentProjectId;
  if (opened) {
    // Other project: tabs of the previous one point at files that don't exist here.
    for (const p of [...openOrder]) closeAnyTab(p);
    openOrder = [];
    closeAllSessions();
    setCollabProject(projectId);
    currentProjectId = projectId;
    showPane('text');
    renderTabbar();
    // PDF, log, code-check marks and outline of the old project must not linger.
    pdfViewer.clear();
    setPdfStale(false);
    els.pdfLogView.textContent = '';
    errorPanel.setLog({});
    lastCompileResult = null;
    editorMgr.setCompileDiagnostics({});
    if (outline) outline.render();
  }
  currentTree = tree;
  mainFile = mf;
  refreshTreeHighlight();
  refreshVisualContext();
  refreshPdfStatus(opened);
  if (isDesktop && !offlineBanner.isOffline()) prewarm([...treeFiles()].filter((p) => fileKind(p) === 'text'));
}

async function loadProject(projectName, projectId) {
  document.getElementById('project-switched')?.remove();
  if (projectId !== getProjectId()) aiPanel?.projectChanged(projectId);
  setProjectId(projectId);
  wsSubscribe(projectId);
  activeProjectRoot = projectName;
  resetTreeSelection();
  const name = projectName;
  els.activeProjectLabel.textContent = name;
  els.projectButton.title = name;
  await Promise.all([loadTree(), commentsManager.loadAll(), applyRole()]);
}

function showToast(text, error) {
  const el = document.createElement('div');
  el.setAttribute('role', 'alert');
  el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:99999;max-width:90vw;padding:10px 16px;border-radius:6px;color:#fff;font:14px sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.35);background:' + (error ? '#b3261e' : '#0b6985');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), error ? 15000 : 4000);
}

// Server says this window's project is gone (moved, archived, deleted, share revoked).
function showProjectGone() {
  if (document.getElementById('project-switched') || !activeProjectRoot) return;
  const bar = document.createElement('div');
  bar.id = 'project-switched';
  bar.setAttribute('role', 'alert');
  bar.appendChild(Object.assign(document.createElement('span'), { textContent: t('Dieses Projekt ist nicht mehr verfügbar (verschoben, archiviert, gelöscht oder Zugriff entzogen).') }));
  const home = Object.assign(document.createElement('button'), { textContent: t('Zur Übersicht') });
  home.addEventListener('click', () => {
    bar.remove();
    projectsView.show();
  });
  bar.append(home);
  bannerArea().appendChild(bar);
}
window.addEventListener('lide-project-gone', showProjectGone);

// Forget the project of this window: no sync, no reconnects, no offline bar for it.
function dropProject() {
  aiPanel?.projectChanged(null);
  for (const p of [...openOrder]) closeAnyTab(p);
  openOrder = [];
  closeAllSessions();
  setCollabProject(null);
  wsSubscribe(null);
  currentProjectId = null;
  activeProjectRoot = '';
  currentTree = null;
  els.fileTree.innerHTML = '';
  showPane('text');
  renderTabbar();
  if (outline) outline.render();
}

// Access revoked or project gone: offer what may not be saved, then drop it.
function projectLost() {
  if (!currentProjectId) return;
  for (const { path, text } of unsavedTexts()) offerText(t`"${path}" ist nicht mehr verfügbar. Dein möglicherweise nicht gespeicherter Stand zum Kopieren:`, text);
  if (!projectsView.isVisible()) showProjectGone();
  dropProject();
}

let myRole = 'owner';
async function applyRole(known) {
  let role = known || 'owner';
  if (!known) {
    try {
      role = (await shareApi.get()).myRole;
    } catch {}
  }
  const promoted = isReadOnlyRole(myRole) && role !== myRole;
  myRole = role;
  const readOnly = isReadOnlyRole(role);
  editorMgr.setReadOnly(readOnly);
  document.body.classList.toggle('role-reviewer', readOnly);
  document.body.classList.toggle('role-viewer', role === 'viewer');
  if (aiPanel) aiPanel.syncMode();
  const reviewMode = storedReviewMode(getProjectId(), role);
  document.getElementById('review-mode-select').value = reviewMode;
  setReviewingMode(reviewMode === 'reviewing');
  els.activeProjectLabel.title = { reviewer: t('Nur kommentieren'), viewer: t('Nur lesen') }[role] || '';
  if (promoted) reconnectSessions();
  if (reviewPanel && reviewPanel.isOpen()) reviewPanel.render();
  if (commentsPanel && commentsPanel.isOpen()) commentsPanel.renderList();
}

async function openProjectById(projectId) {
  try {
    const result = await api.openProject({ projectId });
    mainFile = result.mainFile;
    await loadProject(result.projectName, result.projectId);
    if (result.startFile) await openFile(result.startFile);
  } catch (e) {
    notify(t`Fehler beim Öffnen: ${e.message}`);
  }
}

// --- Kompilieren (R6: Zustand steckt im Button und im Badge, keine
//     eigene Statuszeile) ------------------------------------------------

// Autocompile is a server-side project setting (same as in Settings); the old local switch did nothing.
try {
  localStorage.removeItem('latex-ide-autocompile');
} catch {}

els.compileOptionsBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (isDropdownOpenFor(els.compileOptionsBtn)) return closeDropdown();
  let autoCompile = false;
  try {
    autoCompile = !!(await api.getSettings()).settings.autocompile;
  } catch {}
  openDropdown(
    els.compileOptionsBtn,
    [
      { label: t('Jetzt kompilieren'), icon: 'play', onClick: () => els.compileBtn.click() },
      { type: 'divider' },
      {
        label: t('Automatisch kompilieren (beim Speichern)'),
        checked: autoCompile,
        onClick: () => api.saveSettings({ autocompile: !autoCompile }).catch((err) => notify(t`Einstellung konnte nicht gespeichert werden: ${err.message}`)),
      },
      { label: t('Logs anzeigen'), icon: 'bug', onClick: () => errorPanel.show() },
    ],
    { align: 'left' }
  );
});

els.downloadPdfBtn.addEventListener('click', once(async () => {
  const p = pdfViewer.getCurrentPath();
  if (!p) return notify(t('Noch kein PDF vorhanden - zuerst kompilieren.'), t('Hinweis'));
  const pid = currentProjectId;
  if ((await refreshPdfStatus())?.stale && !(await askConfirm({ title: t('PDF veraltet'), text: t('Das PDF ist veraltet: Quelldateien wurden seit dem letzten Kompilieren geändert. Trotzdem herunterladen?'), okText: t('Herunterladen') }))) return;
  if (pid !== currentProjectId) return;
  const projectName = activeProjectRoot.split(/[\\/]/).pop() || 'dokument';
  const res = await fetch(withPid(`/api/pdf?path=${encodeURIComponent(p)}`));
  if (!res.ok) return notify(t('PDF konnte nicht heruntergeladen werden.'));
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${projectName}.pdf`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}));

let lastCompileResult = null; // für den Kontext des KI-Chats
els.compileBtn.addEventListener('click', async () => {
  showView('pdf');
  els.compileBtn.disabled = true;
  els.compileBtn.textContent = t('Kompiliere…');
  try {
    // Desktop app compiles locally and may be offline: hand it the live texts.
    const result = await api.compile(isDesktop ? openTexts() : undefined);
    els.pdfLogView.textContent = result.log;
    errorPanel.setLog(result);
    lastCompileResult = result;
    editorMgr.setCompileDiagnostics(result);
    if (result.success) {
      errorPanel.hide();
    } else if (!result.pdfPath) {
      // Ohne PDF ist die Log-Ansicht das einzig Sinnvolle in der Spalte
      errorPanel.show();
    }
    if (result.pdfPath) pdfViewer.load(result.pdfPath);
  } catch (e) {
    els.pdfLogView.textContent = String(e.message || e);
    errorPanel.setLog({ errors: [{ file: '', line: null, message: e.message }] });
    errorPanel.show();
  } finally {
    els.compileBtn.disabled = false;
    els.compileBtn.textContent = t('Kompilieren');
    refreshPdfStatus();
  }
});

const searchPanelApi = setupSearchPanel({
  onOpenResult: (file, line) => openFile(file, line),
});

setupProjectDialog({
  onOpened: async ({ projectName, mainFile: mf, startFile, projectId }) => {
    mainFile = mf;
    await loadProject(projectName, projectId);
    projectsView.hide();
    if (startFile) await openFile(startFile);
  },
});

const projectsView = setupProjectsView({
  onOpenProject: openProjectById,
  currentUser,
});

commentsPanel = setupCommentsPanel({
  commentsManager,
  editorMgr,
  currentUser,
  getRole: () => myRole,
  getActivePath: () => editorMgr.getActivePath(),
});

reviewPanel = setupReviewPanel({
  editorMgr,
  getActivePath: () => editorMgr.getActivePath(),
});

{
  const sel = document.getElementById('review-mode-select');
  sel.value = 'editing'; // Browser-Wiederherstellung nach Reload ignorieren; applyRole setzt je Projekt
  sel.addEventListener('change', (e) => {
    setReviewingMode(e.target.value === 'reviewing');
    storeReviewMode(getProjectId(), e.target.value);
  });
}

const newFileDialog = setupNewFileDialog({
  onCreated: async (newPath) => {
    await loadTree();
    if (fileKind(newPath) === 'text') openFile(newPath);
  },
  onUpload: uploadDroppedFiles,
});

const newFolderDialog = setupNewFolderDialog({ onCreated: () => loadTree() });

const wordCountDialog = setupWordCountDialog({ getTexts: () => (isDesktop && offlineBanner.isOffline() ? openTexts() : undefined) });

syncTex = setupSyncTex({
  editorMgr,
  pdfViewer,
  getActivePath: () => editorMgr.getActivePath(),
  onJumpToCode: (file, line) => openFile(file, line),
});

const errorPanel = setupErrorPanel({
  onJumpTo: (file, line) => openFile(file, line),
  onExplain: (e) => aiPanel.explainError(e),
});

const hotkeySettings = setupHotkeySettings();
const shortcutsReference = setupShortcutsReference();
const shareDialog = setupShareDialog({
  currentUser,
  onLeft: () => {
    dropProject();
    document.getElementById('project-switched')?.remove();
    projectsView.show();
  },
});
const historyView = setupHistoryView();
const settingsDialog = setupSettingsDialog({
  editorMgr,
  onShowHotkeys: () => hotkeySettings.show(),
  onPdfViewer: (mode) => pdfViewer.setNative(mode === 'browser'),
  onBreadcrumbs: (on) => document.getElementById('editor-breadcrumbs').classList.toggle('hidden', !on),
  onShowAccount: () => profileDialog.show(),
});
aiPanel = setupAiPanel({
  editorMgr,
  getRole: () => myRole,
  getFiles: treeFiles,
  getLastResult: () => lastCompileResult,
  onShowSettings: () => settingsDialog.show('ki'),
});
const adminDialog = setupAdminDialog({ currentUser, onUpdateRequested: () => checkServerUpdate() });
const profileDialog = setupProfileDialog({
  currentUser,
  onShowAdmin: () => adminDialog.show(),
  onLogout: async () => {
    await authApi.logout();
    location.reload();
  },
});
const helpDialog = setupHelpDialog();

outline = setupOutline({
  editorMgr,
  getActivePath: getActiveOpenPath,
});
outline.render();

const editorToolbar = setupEditorToolbar({
  getView: getVisibleView,
  onFind: () => editorMgr.openSearch(),
  onFindInProject: () => searchPanelApi.toggle(),
  onAddComment: addComment,
  onSetVisual: (on) => editorMgr.setVisual(on),
  isVisual: () => editorMgr.isVisual(),
});

const menuCtx = {
  getView: getVisibleView,
  onFind: () => editorMgr.openSearch(),
  onFindInProject: () => searchPanelApi.toggle(),
  onShowHistory: () => historyView.show(),
  onShowHotkeys: () => hotkeySettings.show(),
  onShowShortcuts: () => shortcutsReference.show(),
  onShowSettings: () => settingsDialog.show(),
  onShowHelp: () => helpDialog.show(),
  onShowAbout: () => helpDialog.showAbout(),
  onAddComment: addComment,
  getPdfPath: () => pdfViewer.getCurrentPath(),
  onZoom: (delta) => pdfViewer.zoom(delta),
  onLayout: (mode) => applyLayout(mode),
  getLayout: () => layoutMode,
  onTreeChanged: () => loadTree(),
  onNewFile: () => newFileDialog.show(''),
  onNewFolder: () => newFolderDialog.show(''),
  onUploadFile: () => newFileDialog.show('', 'upload'),
  onWordCount: () => wordCountDialog.show(),
  onHome: () => projectsView.show(),
  onOpenFolder: () => document.getElementById('btn-open-project').click(),
  canOpenFolder: () => !!currentUser.isAdmin,
  getOutlineVisible: () => !document.getElementById('pane-files').classList.contains('outline-collapsed'),
  onToggleOutline: () => document.querySelector('.outline-toggle').click(),
  getToolbarVisible: () => editorToolbar.isVisible(),
  onToggleToolbar: () => editorToolbar.setVisible(!editorToolbar.isVisible()),
  onDownloadPdf: () => els.downloadPdfBtn.click(),
  // Kopieren geht serverseitig per Namen im eigenen Projektordner: nur für eigene Projekte.
  onMakeCopy: async () => {
    try {
      const own = (await api.listProjects()).localProjects.find((p) => p.id === getProjectId());
      if (own) projectsView.showCopyDialogFor(own.name);
      else notify(t('Nur eigene Projekte können kopiert werden.'), t('Hinweis'));
    } catch (e) {
      notify(t`Fehler: ${e.message}`);
    }
  },
};

setupMenuBar(menuCtx);

// Eigenes Kontextmenü im Editor statt des Browser-Standardmenüs.
editorMgr.view.dom.addEventListener('contextmenu', (e) => {
  if (!editorMgr.getActivePath()) return;
  e.preventDefault();
  const v = editorMgr.view;
  const { text } = editorMgr.getSelection(); // nur für disabled; die Aktionen lesen selbst neu
  const ro = v.state.readOnly;
  const clip = editorClipboard(v, () => editorMgr.getActivePath());
  const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
  const lt = pos == null ? [] : editorMgr.ltActionsAt(pos).map((a) => ({ label: a.name, onClick: () => { a.apply(v); v.focus(); } }));
  openDropdownAt(e.clientX, e.clientY, [
    ...(lt.length ? [...lt, { type: 'divider' }] : []),
    { label: t('Ausschneiden'), shortcut: t('Strg+X'), disabled: !text || ro, onClick: clip.cut },
    { label: t('Kopieren'), shortcut: t('Strg+C'), disabled: !text, onClick: clip.copy },
    { label: t('Hier einfügen'), shortcut: t('Strg+V'), disabled: ro, onClick: clip.paste },
    { type: 'divider' },
    { label: t('Kommentar hinzufügen'), icon: 'comment', disabled: !text || myRole === 'viewer', onClick: () => commentsPanel.triggerAddComment() },
    { label: t('Zur Stelle im PDF springen'), onClick: () => syncTex.syncToPdf() },
  ], { className: 'context-menu' });
});
setupModals();
setupLayoutMenu(menuCtx);
setupProjectMenu(menuCtx);

// Arbitrary local-folder access only makes sense for the admin (who runs the
// server and may open folders outside projects/) - non-admin accounts are restricted server-side to their own
// isolated projects/users/<id>/ folder anyway, so the dialog would just
// produce confusing 403s for them.
if (!currentUser.isAdmin) document.getElementById('btn-open-project').classList.add('hidden');

// Die Suche hatte bisher keinen eigenen Button (nur Strg+F) - im Redesign
// ist sie ein Rail-Tab und braucht deshalb eine Verdrahtung.
document.getElementById('btn-search').addEventListener('click', () => searchPanelApi.toggle());
for (const [ids, dlg] of [[['btn-settings', 'btn-dash-settings'], settingsDialog], [['btn-help', 'btn-dash-help'], helpDialog], [['btn-profile', 'btn-dash-profile'], profileDialog]]) {
  for (const id of ids) document.getElementById(id).addEventListener('click', () => dlg.show());
}
document.getElementById('btn-tree-new-folder').addEventListener('click', () => createTreeFolder(''));
document.getElementById('btn-tree-new-file').addEventListener('click', () => createTreeFile(''));
document.getElementById('btn-tree-upload').addEventListener('click', () => newFileDialog.show('', 'upload'));
document.getElementById('btn-cancel-comment-2').addEventListener('click', () =>
  document.getElementById('btn-cancel-comment').click()
);

// Escape schließt Dialoge über modals.js (einzeln, oberster zuerst); hier nur der Fokusmodus,
// und nur wenn nichts anderes die Taste schon verbraucht hat.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if ([...document.querySelectorAll('.modal-backdrop')].some((b) => b.getClientRects().length)) return;
  if (appEl.classList.contains('layout-focus')) applyLayout('split');
});

registerAction('compile', () => els.compileBtn.click());
registerAction('toggleAllProjects', () => projectsView.toggle());
registerAction('toggleComments', () => commentsPanel.toggle());
registerAction('toggleAi', () => aiPanel.toggle());
registerAction('toggleErrors', () => errorPanel.toggle());
registerAction('toggleSearch', () => searchPanelApi.toggle());
// Strg+F: Suchen/Ersetzen-Leiste unten im Editor, in beiden Scopes registriert
// (greift also auch, wenn der Fokus gerade außerhalb des Editors liegt). Fokus im PDF: PDF-Suche (#294).
registerAction('searchInFile', () => {
  if (!document.activeElement?.closest('#pdf-pane') || !pdfSearch.open()) editorMgr.openSearch();
});
registerAction('searchInFileEditor', () => editorMgr.openSearch());
registerAction('toggleHistory', () => historyView.toggle());
registerAction('closeTab', () => closeActiveTab());
registerAction('nextTab', () => cycleTab(1));
registerAction('prevTab', () => cycleTab(-1));
// Strg+B/Strg+I gehören im Vim-/Emacs-Modus dem jeweiligen Modus.
const formatKey = (cmd) => (v) => (editorMgr.hasModalKeys() ? false : wrapSelection(v, `\\${cmd}{`, '}'));
registerAction('bold', formatKey('textbf'));
registerAction('italic', formatKey('textit'));
registerAction('addComment', addComment);
registerAction('syncToPdf', () => syncTex.syncToPdf());
initGlobalHotkeys();

// --- Live collaboration status + conflicts ---
setCollabUser(currentUser);
configureCollab({
  onStatus: (online) => offlineBanner.set(!online),
  onConflicts: (path) => {
    editorMgr.refreshConflicts(path);
    if (path === editorMgr.getActivePath() && listConflicts(path).length) reviewPanel.show();
    else if (reviewPanel.isOpen()) reviewPanel.render();
  },
  // Server re-created the doc or the file vanished: reopen / drop the tab.
  onReset: (path) => {
    editorMgr.closeTab(path);
    if (openOrder.includes(path)) openFile(path, undefined, { keepView: true });
  },
  onGone: (path) => {
    closeTabs([path]);
    loadTree();
  },
  onRevoked: projectLost,
  // Every open doc of the project gets 4410 at once -> one notice.
  onProjectGone: () => {
    if (projectGoneNotice) return;
    projectGoneNotice = setTimeout(() => (projectGoneNotice = null), 2000);
    closeAllSessions();
    // Vom Dashboard aus selbst umbenannt/gelöscht: kein Dialog.
    if (projectsView.isVisible()) return projectLost();
    projectsView.show();
    notify(t('Das Projekt wurde vom Eigentümer umbenannt, archiviert oder gelöscht. Deine Änderungen sind gespeichert.'), t('Hinweis'));
  },
});
let projectGoneNotice = null;
// Offline = the banner, nothing else: alerts that only say "server unreachable" are dropped.
const offlineNoise = (msg) => offlineBanner.isOffline() && isOfflineNoise(msg);
setMessageFilter(offlineNoise);
const nativeAlert = window.alert.bind(window);
window.alert = (msg) => {
  if (!offlineNoise(msg)) nativeAlert(msg);
};

// Desktop app: the local proxy pings the server every 2 s; we ask it every 2 s (cheap, localhost)
// and on the browser's own offline/online events. Back online -> reload the tree (starts prewarm).
let proxyOnline = true;
async function pollDesktopState() {
  const d = await fetch('/api/desktop/info').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!d || !d.desktop) return;
  isDesktop = true;
  window.dispatchEvent(new CustomEvent('lide-offline', { detail: d.online === false }));
  if (d.online && !proxyOnline && currentProjectId) loadTree().catch(() => {});
  proxyOnline = d.online !== false;
  showSyncWarnings(d.warnings || []);
}

// Desktop sync warnings (emergency brake, case-only names): the proxy forgets them after the next
// clean sync, so the banner keeps every text it has shown until the user closes it.
const seenSyncWarnings = new Set();
function showSyncWarnings(list) {
  const fresh = list.filter((w) => !seenSyncWarnings.has(w));
  if (!fresh.length) return;
  let bar = document.getElementById('sync-warning');
  if (!bar) {
    bar = Object.assign(document.createElement('div'), { id: 'sync-warning', role: 'alert' });
    const close = Object.assign(document.createElement('button'), { className: 'update-banner-close', textContent: '×', title: t('Ausblenden') });
    close.addEventListener('click', () => bar.remove());
    bar.appendChild(close);
    bannerArea().appendChild(bar);
  }
  for (const w of fresh) {
    seenSyncWarnings.add(w);
    bar.appendChild(Object.assign(document.createElement('div'), { textContent: t`Lokale Kopie – ${tServer(w)}` }));
  }
}
// "Öffnen mit" (#212): Desktop-Shell lädt /?open=<Dateipfad>; nur der lokale Proxy ordnet ihn einem Projekt zu.
async function openFromUrl() {
  const u = new URL(location.href);
  const file = u.searchParams.get('open');
  if (!file) return;
  u.searchParams.delete('open');
  history.replaceState(null, '', u.pathname + u.search + u.hash);
  const hit = await fetch('/api/desktop/resolve-open?path=' + encodeURIComponent(file)).then((r) => r.json()).catch(() => ({}));
  if (!hit.projectId) return notify(t`Datei liegt nicht in einem LaTeX-IDE-Projekt: ${file.split(/[\\/]/).pop()}`, t('Hinweis'));
  await openProjectById(hit.projectId);
  await openFile(hit.rel);
}
fetch('/api/desktop/info')
  .then((r) => (r.ok ? r.json() : {}))
  .then((d) => {
    isDesktop = !!d.desktop;
    if (isDesktop && d.online === false) offlineBanner.set(true);
    if (isDesktop) {
      proxyOnline = d.online !== false;
      setInterval(pollDesktopState, 2000);
      window.addEventListener('offline', pollDesktopState);
      window.addEventListener('online', pollDesktopState);
      checkDesktopUpdate();
      openFromUrl();
    }
  })
  .catch(() => {});

// Admins: banner when GitHub has a newer server release (text/button depend on UPDATE_MODE).
// In button mode the host cron picks the request up within a minute; the banner then follows
// .update-status (written by scripts/server-update.sh) until the new version answers.
async function checkServerUpdate() {
  document.getElementById('update-banner')?.remove(); // re-run from the admin page
  const u = await adminApi.updateStatus().catch(() => null);
  if (!u) return;
  showSourceWarning(u.sourceWarning);
  showSecurityWarning(u.securityWarning);
  const st = u.status;
  const running = st && st.state === 'running';
  if (!u.available && !running) return;
  const bar = document.createElement('div');
  bar.id = 'update-banner';
  const text = document.createElement('span');
  bar.appendChild(text);
  const log = document.createElement('details');
  log.hidden = true;
  log.append(Object.assign(document.createElement('summary'), { textContent: t('Protokoll') }), document.createElement('pre'));
  bar.appendChild(log);
  const win = u.installKind === 'windows';
  if (win && u.setupUrl && u.available) bar.appendChild(Object.assign(document.createElement('a'), { href: u.setupUrl, rel: 'noopener', textContent: t('LatexIDE-Setup.exe herunterladen') }));
  if (u.url) bar.appendChild(Object.assign(document.createElement('a'), { href: u.url, target: '_blank', rel: 'noopener', textContent: t('Release-Notizen') }));
  const close = Object.assign(document.createElement('button'), { className: 'update-banner-close', textContent: '×', title: t('Ausblenden') });
  let timer = null;
  close.addEventListener('click', () => { clearTimeout(timer); bar.remove(); });

  // .update-status holds release tags (v1.2.3), the API plain versions (1.2.3).
  const ver = (x) => String(x || '').replace(/^v/, '');
  const from = u.current;
  const target = u.version;
  const failed = (s) => {
    text.textContent = t`Update auf ${ver(s.to) || target} fehlgeschlagen (${new Date(s.at).toLocaleString(locale)}). Details im Protokoll bzw. in latex-update.log auf dem Server.`;
    log.querySelector('pre').textContent = s.log || '';
    log.hidden = !s.log;
  };
  // Poll until the server reports the new version (fetch errors = container is restarting).
  // Give up after ~30 min (script killed, server not coming back) instead of polling forever.
  let polls = 0;
  const follow = () => {
    timer = setTimeout(async () => {
      if (!bar.isConnected) return;
      if (++polls > 180) { text.textContent = t`Update auf ${target}: nach 30 Minuten noch nicht fertig. Bitte auf dem Server prüfen (latex-update.log).`; return; }
      const v = await adminApi.updateStatus().catch(() => null);
      if (!v) { text.textContent = t`Update auf ${target}: Server startet neu …`; return follow(); }
      if (v.current !== from) {
        text.textContent = t`Version ${v.current} installiert. `;
        const reload = Object.assign(document.createElement('button'), { textContent: t('Neu laden') });
        reload.addEventListener('click', () => location.reload());
        text.after(reload);
        return;
      }
      const s = v.status;
      const fresh = s && s.at !== seenAt; // new status line since we started watching (no clock comparison)
      if (fresh && s.state === 'failed' && (!s.from || ver(s.from) === from)) return failed(s);
      // Script finished but this server still reports the old version (e.g. .release already on the new tag).
      if (fresh && s.state === 'done') { text.textContent = t`Update-Skript meldet ${ver(s.to)} als installiert, der Server läuft aber noch mit ${from}. Bitte auf dem Server prüfen (latex-update.log).`; return; }
      text.textContent = s && s.state === 'running'
        ? t`Update auf ${ver(s.to) || target} läuft (Backup, Download, Neubau – dauert einige Minuten) …`
        : t`Update auf ${target} angefordert, startet innerhalb einer Minute …`;
      follow();
    }, 10000);
  };
  const seenAt = st ? st.at : null;

  if (running) {
    text.textContent = t`Update auf ${ver(st.to) || target} läuft (Backup, Download, Neubau – dauert einige Minuten) …`;
    follow();
  } else if (u.requested) {
    text.textContent = t`Update auf ${target} angefordert, startet innerhalb einer Minute …`;
    follow();
  } else {
    text.textContent = t`Server-Update verfügbar: Version ${target} (installiert: ${from}). ` +
      (u.installKind === 'windows' ? t('Neues Setup herunterladen und ausführen (Daten und Einstellungen bleiben erhalten).') : u.mode === 'auto' ? t('Wird nachts automatisch installiert (mit Backup).') : u.mode === 'button' ? '' : t('Installation auf dem Server per scripts/server-update.sh.'));
    if (st && st.state === 'failed' && (!st.from || ver(st.from) === from)) failed(st);
    if (u.mode === 'button' && !win) {
      const btn = Object.assign(document.createElement('button'), { textContent: st && st.state === 'failed' ? t('Erneut versuchen') : t('Jetzt aktualisieren') });
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await adminApi.requestUpdate();
        } catch (e) { btn.disabled = false; return notify(e.message); }
        btn.remove();
        log.hidden = true;
        text.textContent = t`Update auf ${target} angefordert, startet innerhalb einer Minute …`;
        follow();
      });
      text.after(btn);
    }
  }
  bar.appendChild(close);
  bannerArea().appendChild(bar);
}
if (currentUser.isAdmin) checkServerUpdate();

// Banner area above the app (index.html #banners): part of the page flow, covers nothing (#263).
function bannerArea() {
  return document.getElementById('banners');
}

// Admins: the server runs a git checkout with local changes but links /source to its commit
// (no SOURCE_URL, AGPL-3.0 §13). Text from the server, shown until closed for this page load.
function showSourceWarning(text) {
  document.getElementById('source-warning')?.remove();
  if (!text) return;
  const bar = Object.assign(document.createElement('div'), { id: 'source-warning', role: 'alert' });
  bar.appendChild(Object.assign(document.createElement('div'), { textContent: t`Quellcode-Hinweis: ${tServer(text)}` }));
  const close = Object.assign(document.createElement('button'), { className: 'update-banner-close', textContent: '×', title: t('Ausblenden') });
  close.addEventListener('click', () => bar.remove());
  bar.appendChild(close);
  bannerArea().prepend(bar); // above the update banner
}

// Admins: audit log threshold exceeded (#176), same look as the source warning.
function showSecurityWarning(text) {
  document.getElementById('security-warning')?.remove();
  if (!text) return;
  const bar = Object.assign(document.createElement('div'), { id: 'security-warning', role: 'alert' });
  bar.appendChild(Object.assign(document.createElement('div'), { textContent: t`Sicherheitswarnung: ${tServer(text)} – Admin-Menü → Sicherheitsereignisse` }));
  const close = Object.assign(document.createElement('button'), { className: 'update-banner-close', textContent: '×', title: t('Ausblenden') });
  close.addEventListener('click', () => bar.remove());
  bar.appendChild(close);
  bannerArea().prepend(bar);
}

// Desktop app: the local server asks GitHub for a newer release.
async function checkDesktopUpdate() {
  const u = await fetch('/api/desktop/update').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!u || !u.available) return;
  if (!(await askConfirm({ title: t('Update verfügbar'), text: t`Version ${u.version} (installiert: ${u.current}).\n\nJetzt installieren? Die App wird dafür beendet.`, okText: t('Installieren') }))) return;
  const csrf = document.cookie.match(/(?:^|; )csrfToken=([^;]*)/);
  const r = await fetch('/api/desktop/update/install', { method: 'POST', headers: csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf[1]) } : {} }).catch(() => null);
  if (r?.ok) return;
  const msg = r && (await r.json().catch(() => null))?.error;
  notify(msg ? tServer(msg) : t('Update konnte nicht geladen werden. Später erneut versuchen.'));
}

// Events of another project (this user's active project was switched in another window) are dropped.
const forThisProject = (handlers) =>
  Object.fromEntries(Object.entries(handlers).map(([k, fn]) => [k, (msg) => (msg.projectId && msg.projectId !== currentProjectId ? undefined : fn(msg))]));
connectWs(forThisProject({
  fileChanged: (msg) => {
    editorMgr.applyExternalChange(msg.path, msg.content, msg.changedRanges);
    renderTabbar();
    scheduleOutlineRefresh();
    schedulePdfStatus();
  },
  fileDeleted: (msg) => {
    closeTabsUnder(msg.path);
    loadTree();
  },
  treeChanged: () => { clearPdfThumbs(); loadTree(); },
  // Nur das gerade gezeigte PDF neu laden (oder das erste, falls noch keins offen ist).
  pdfChanged: (msg) => {
    const cur = pdfViewer.getCurrentPath();
    if (msg.path && (!cur || msg.path === cur)) pdfViewer.load(msg.path);
  },
  compileStatus: (msg) => {
    if (msg.status === 'running') {
      els.compileBtn.textContent = t('Kompiliere…');
      return;
    }
    // Final state (also for runs started in another window / by autocompile): never stay on "Kompiliere…".
    els.compileBtn.disabled = false;
    els.compileBtn.textContent = t('Kompilieren');
    refreshPdfStatus();
    if (typeof msg.log === 'string') els.pdfLogView.textContent = msg.log;
    // Auto-compiles and runs of other users: show their error list too.
    if (msg.errors || msg.warnings) {
      errorPanel.setLog(msg);
      editorMgr.setCompileDiagnostics(msg);
    }
  },
  projectGone: projectLost,
  roleChanged: (msg) => {
    if (msg.role === myRole) return;
    applyRole(msg.role); // applies synchronously when the role is given
    const text = {
      reviewer: t('Deine Rolle wurde geändert: Du kannst dieses Projekt jetzt nur kommentieren.'),
      viewer: t('Deine Rolle wurde geändert: Du kannst dieses Projekt jetzt nur lesen.'),
    }[msg.role] || t('Deine Rolle wurde geändert: Du kannst dieses Projekt jetzt bearbeiten.');
    notify(text, t('Hinweis'));
  },
  saveFailed: (msg) => {
    showToast(
      msg.failed
        ? t`Speichern von ${msg.path} auf dem Server fehlgeschlagen – der Server versucht es erneut. Tab nicht schließen.`
        : t`${msg.path} wurde wieder gespeichert.`,
      msg.failed,
    );
  },
  quotaExceeded: (msg) => showToast(tServer(msg.message), true),
  commentsChanged: async (msg) => {
    await commentsManager.loadAll();
    editorMgr.refreshCommentsForPath(msg.path, commentsManager.getForFile(msg.path));
    if (commentsPanel.isOpen() && editorMgr.getActivePath() === msg.path) commentsPanel.renderList();
  },
}), {
  // Events were missed while disconnected: reload tree and (re)subscribe happens in the client.
  // Events missed while disconnected: reload tree and comments.
  onReconnect: async () => {
    if (!currentProjectId) return;
    loadTree().catch(() => {});
    shareApi.get().then((r) => r.myRole !== myRole && applyRole(r.myRole)).catch(() => {});
    await commentsManager.loadAll();
    const p = editorMgr.getActivePath();
    if (p) editorMgr.refreshCommentsForPath(p, commentsManager.getForFile(p));
  },
  onUnauthorized: () => location.reload(),
});

(async function init() {
  let join = null;
  try {
    join = sessionStorage.getItem('latex-ide-join');
    sessionStorage.removeItem('latex-ide-join');
  } catch {}
  if (join) {
    try {
      const { projectId } = await shareApi.join(join);
      return openProjectById(projectId);
    } catch (e) {
      notify(e.message);
    }
  }
  // Start und Login landen immer in der Projektübersicht, nicht im zuletzt aktiven Projekt.
  projectsView.show();
})();

}
