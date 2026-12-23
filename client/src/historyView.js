// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { api, getProjectId } from './api.js';
import { askConfirm, askText, once, showMessage } from './dialogs.js';
import { renderTree } from './fileTree.js';
import { t, locale } from './i18n.js';

const TRIGGER_LABEL = { autosave: t('Autosave'), compile: t('Kompilieren'), autocompile: t('Auto-Kompilieren'), restore: t('Wiederhergestellt'), ai: t('KI-Assistent') };

const hasPath = (nodes, path) => (nodes || []).some((n) => n.path === path || (n.children && hasPath(n.children, path)));

// Dateien des gewählten Stands, die es heute nicht mehr gibt, als gelöschte Knoten in den Baum einsetzen (#266).
export function withDeleted(tree, files) {
  const copy = (nodes) => nodes.map((n) => (n.children ? { ...n, children: copy(n.children) } : n));
  const out = copy(tree);
  for (const file of files || []) {
    if (hasPath(tree, file)) continue;
    const parts = file.split('/');
    let nodes = out;
    parts.forEach((name, i) => {
      const type = i < parts.length - 1 ? 'dir' : 'file';
      let node = nodes.find((n) => n.name === name && n.type === type);
      if (!node) {
        node = { type, name, path: parts.slice(0, i + 1).join('/'), deleted: true, ...(type === 'dir' && { children: [] }) };
        nodes.push(node);
        nodes.sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
      }
      nodes = node.children;
    });
  }
  return out;
}

const formatSize = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1).replace('.', locale === 'de-DE' ? ',' : '.')} MB`);

// Sicherung vor einer Wiederherstellung (trigger restore ohne Label) nicht als "Wiederhergestellt" ausgeben.
const triggerLabel = (e) => (e.trigger === 'restore' && !e.label ? t('Vor Wiederherstellung') : TRIGGER_LABEL[e.trigger] || e.trigger);

// Labels, die der Server selbst vergibt, nur in der Anzeige übersetzen; eigene Namen bleiben.
function shownLabel(label) {
  const m = /^(vor KI|Wiederhergestellt|Vor UTF-8-Umwandlung|Vor Literatur-Import): ([^]*)$/.exec(label);
  if (!m) return label;
  const [, kind, rest] = m;
  if (kind === 'vor KI') return t`vor KI: ${rest}`;
  if (kind === 'Wiederhergestellt') return t`Wiederhergestellt: ${rest}`;
  if (kind === 'Vor UTF-8-Umwandlung') return t`Vor UTF-8-Umwandlung: ${rest}`;
  return t`Vor Literatur-Import: ${rest}`;
}

function formatDateHeader(iso) {
  return new Date(iso).toLocaleDateString(locale, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

function formatTime(iso) {
  return new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

const notify = (text) => showMessage({ title: t('Fehler'), text });

export function setupHistoryView() {
  const view = document.getElementById('history-view');
  const btnOpen = document.getElementById('btn-history');
  const btnClose = document.getElementById('btn-close-history');
  const tabAll = document.getElementById('history-tab-all');
  const tabLabels = document.getElementById('history-tab-labels');
  const tabTrash = document.getElementById('history-tab-trash');
  const fileTreeEl = document.getElementById('history-file-tree');
  const listEl = document.getElementById('history-snapshot-list');
  const diffEmpty = document.getElementById('history-diff-empty');
  const diffContent = document.getElementById('history-diff-content');
  const restoreBar = document.getElementById('history-restore-bar');
  const btnRestore = document.getElementById('btn-history-restore');

  let mode = 'all'; // 'all' | 'labels' | 'trash'
  let entries = [];
  let trash = [];
  let currentTree = null;
  let selectedFile = null;
  let selectedSnapshotId = null;

  // Die Tab-Zeile liegt seit dem R1-Umbau in #editor-pane (also in #main),
  // deshalb genügt hier das Aus-/Einblenden von #main.
  function show() {
    view.classList.remove('hidden');
    document.getElementById('main').classList.add('hidden');
    refresh();
  }

  function hide() {
    view.classList.add('hidden');
    document.getElementById('main').classList.remove('hidden');
  }

  function isVisible() {
    return !view.classList.contains('hidden');
  }

  function toggle() {
    isVisible() ? hide() : show();
  }

  async function refresh() {
    let tree;
    let historyEntries;
    let items;
    try {
      [{ tree }, { entries: historyEntries }, { items }] = await Promise.all([api.getTree(), api.getHistory(), api.getTrash()]);
    } catch (e) {
      listEl.textContent = t`Verlauf konnte nicht geladen werden: ${e.message}`;
      return;
    }
    entries = historyEntries;
    currentTree = tree;
    trash = items;
    // Auswahl aus einem anderen Projekt (oder verschwundene Datei/Version) verwerfen
    if (selectedSnapshotId && !entries.some((e) => e.id === selectedSnapshotId)) selectedSnapshotId = null;
    renderFileTree();
    loadDiff();
    renderList();
  }

  // Baum des gewählten Stands: heutiger Bestand plus dort vorhandene, inzwischen gelöschte Dateien.
  const shownTree = () => withDeleted(currentTree, entries.find((e) => e.id === selectedSnapshotId)?.files);

  function renderFileTree() {
    if (!currentTree) return;
    const tree = shownTree();
    if (selectedFile && !hasPath(tree, selectedFile)) selectedFile = null;
    renderTree(fileTreeEl, tree, {
      activePath: selectedFile,
      mainFile: null,
      onOpen: (path) => {
        selectedFile = path;
        renderFileTree();
        loadDiff();
      },
      onSetMain: () => {},
    });
  }

  function renderList() {
    listEl.innerHTML = '';
    if (mode === 'trash') return renderTrash();
    const visible = mode === 'labels' ? entries.filter((e) => e.label) : entries;
    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'history-list-empty';
      empty.textContent = mode === 'labels' ? t('Noch keine benannten Versionen.') : t('Noch keine Versionen vorhanden.');
      listEl.appendChild(empty);
      return;
    }

    let lastDateHeader = null;
    for (const entry of visible) {
      const dateHeader = formatDateHeader(entry.createdAt);
      if (dateHeader !== lastDateHeader) {
        const header = document.createElement('div');
        header.className = 'history-date-header';
        header.textContent = dateHeader;
        listEl.appendChild(header);
        lastDateHeader = dateHeader;
      }

      const item = document.createElement('div');
      item.className = 'history-item' + (entry.id === selectedSnapshotId ? ' active' : '');
      item.addEventListener('click', () => {
        selectedSnapshotId = entry.id;
        renderList();
        renderFileTree();
        loadDiff();
      });

      const top = document.createElement('div');
      top.className = 'history-item-top';
      const time = document.createElement('span');
      time.textContent = formatTime(entry.createdAt);
      top.appendChild(time);
      const trigger = document.createElement('span');
      trigger.className = 'history-item-trigger';
      trigger.textContent = triggerLabel(entry);
      top.appendChild(trigger);
      item.appendChild(top);

      if (entry.label) {
        const label = document.createElement('div');
        label.className = 'history-item-label';
        label.textContent = '🏷 ' + shownLabel(entry.label);
        item.appendChild(label);
      }

      const labelBtn = document.createElement('button');
      labelBtn.className = 'history-label-btn';
      labelBtn.textContent = entry.label ? t('Umbenennen') : t('+ Label');
      labelBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const name = await askText({ title: t('Version benennen'), label: t('Name für diese Version:'), value: entry.label || '' });
        if (!name || !name.trim()) return;
        try {
          await api.addHistoryLabel(entry.id, name.trim());
          await refresh();
        } catch (err) {
          notify(t`Label konnte nicht gesetzt werden: ${err.message}`);
        }
      });
      item.appendChild(labelBtn);

      listEl.appendChild(item);
    }
  }

  function trashButton(text, className, onClick) {
    const btn = document.createElement('button');
    btn.className = `history-label-btn trash-action ${className}`;
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  }

  const emptyTrash = once(async () => {
    const pid = getProjectId();
    const ok = await askConfirm({ title: t('Papierkorb leeren'), text: t('Alle Dateien im Papierkorb werden endgültig gelöscht. Das lässt sich nicht rückgängig machen.'), okText: t('Endgültig löschen'), danger: true });
    if (!ok || pid !== getProjectId()) return;
    try {
      await api.emptyTrash();
    } catch (e) {
      notify(t`Papierkorb leeren fehlgeschlagen: ${e.message}`);
    }
    await refresh();
  });

  function renderTrash() {
    if (!trash.length) {
      const empty = document.createElement('div');
      empty.className = 'history-list-empty';
      empty.textContent = t('Der Papierkorb ist leer.');
      listEl.appendChild(empty);
      return;
    }
    listEl.appendChild(trashButton(t('Papierkorb leeren'), 'danger', emptyTrash));
    for (const item of trash) {
      const row = document.createElement('div');
      row.className = 'history-item history-trash-item';
      const name = document.createElement('div');
      name.className = 'history-trash-name';
      name.textContent = item.path;
      row.appendChild(name);
      const info = document.createElement('div');
      info.className = 'history-item-trigger history-item-top';
      const date = document.createElement('span');
      date.textContent = item.deletedAt ? new Date(item.deletedAt).toLocaleDateString(locale) : t('Datum unbekannt');
      const size = document.createElement('span');
      size.textContent = formatSize(item.size);
      info.append(date, size);
      row.appendChild(info);
      const restore = trashButton(t('Wiederherstellen'), '', async () => {
        try {
          await api.restoreTrash(item.id);
        } catch (e) {
          notify(t`Wiederherstellen fehlgeschlagen: ${e.message}`);
        }
        await refresh();
      });
      restore.setAttribute('aria-label', t`${item.path} wiederherstellen`);
      row.appendChild(restore);
      listEl.appendChild(row);
    }
  }

  async function loadDiff() {
    restoreBar.classList.toggle('hidden', !selectedFile || !selectedSnapshotId);
    const deleted = !!selectedFile && !hasPath(currentTree, selectedFile);
    btnRestore.textContent = deleted ? t('Gelöschte Datei aus dieser Version wiederherstellen') : t('Diese Datei auf die gewählte Version zurücksetzen');
    if (!selectedFile || !selectedSnapshotId) {
      diffEmpty.classList.remove('hidden');
      diffContent.classList.add('hidden');
      return;
    }
    try {
      const { parts } = await api.getHistoryDiff(selectedSnapshotId, 'current', selectedFile);
      renderDiff(parts);
      diffEmpty.classList.add('hidden');
      diffContent.classList.remove('hidden');
    } catch (e) {
      diffContent.innerHTML = '';
      const err = document.createElement('div');
      err.className = 'history-diff-error';
      err.textContent = t`Diff konnte nicht geladen werden: ${e.message}`;
      diffContent.appendChild(err);
      diffEmpty.classList.add('hidden');
      diffContent.classList.remove('hidden');
    }
  }

  function renderDiff(parts) {
    diffContent.innerHTML = '';
    for (const part of parts) {
      const lines = part.value.split('\n');
      if (lines[lines.length - 1] === '') lines.pop(); // trailing split artifact from a value ending in \n
      for (const lineText of lines) {
        const row = document.createElement('div');
        row.className = 'diff-line' + (part.added ? ' diff-line-add' : part.removed ? ' diff-line-del' : '');
        const marker = document.createElement('span');
        marker.className = 'diff-line-marker';
        marker.textContent = part.added ? '+' : part.removed ? '-' : ' ';
        row.appendChild(marker);
        const text = document.createElement('span');
        text.textContent = lineText;
        row.appendChild(text);
        diffContent.appendChild(row);
      }
    }
  }

  btnRestore.addEventListener('click', once(async () => {
    if (!selectedFile || !selectedSnapshotId) return;
    const [file, id, pid] = [selectedFile, selectedSnapshotId, getProjectId()];
    const question = hasPath(currentTree, file)
      ? t`"${file}" auf die gewählte Version zurücksetzen? Der aktuelle Stand bleibt im Verlauf erhalten.`
      : t`Gelöschte Datei "${file}" aus der gewählten Version wiederherstellen?`;
    const ok = await askConfirm({ title: t('Version wiederherstellen'), text: question, okText: t('Wiederherstellen'), danger: true });
    if (!ok || pid !== getProjectId()) return;
    try {
      await api.restoreHistoryFile(id, file);
      await refresh();
      await loadDiff();
    } catch (e) {
      notify(t`Wiederherstellen fehlgeschlagen: ${e.message}`);
    }
  }));

  // Esc wie bei den anderen Ansichten (#271): nur unverbraucht und ohne Dialog darüber.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !isVisible()) return;
    if ([...document.querySelectorAll('.modal-backdrop')].some((b) => b.getClientRects().length)) return;
    e.preventDefault();
    hide();
  });

  btnOpen.addEventListener('click', show);
  btnClose.addEventListener('click', hide);
  const tabs = { all: tabAll, labels: tabLabels, trash: tabTrash };
  for (const [key, tab] of Object.entries(tabs)) {
    tab.addEventListener('click', () => {
      mode = key;
      for (const other of Object.values(tabs)) other.classList.toggle('active', other === tab);
      renderList();
    });
  }

  return { show, hide, toggle, isVisible };
}
