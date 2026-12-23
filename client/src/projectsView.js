// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { api } from './api.js';
import { t, tServer, locale } from './i18n.js';
import { askText, askConfirm, showMessage } from './dialogs.js';
import { addRowMenu } from './mobileView.js';

function formatLastModified(ms) {
  if (!ms) return '–';
  const diffMs = Date.now() - ms;
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return t('gerade eben');
  if (diffMin < 60) return t`vor ${diffMin} Min.`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return t`vor ${diffH} Std.`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 30) return diffD === 1 ? t('vor 1 Tag') : t`vor ${diffD} Tagen`;
  return new Date(ms).toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Erster freier Name „X (Copy)“, „X (Copy 2)“, … innerhalb der 100 Zeichen des Servers (#271).
export function copyName(name, existing) {
  const taken = new Set(existing.map((n) => n.toLowerCase()));
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? ' (Copy)' : ` (Copy ${i})`;
    const candidate = name.slice(0, 100 - suffix.length) + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

const VIEW_TITLES = { projects: t('Alle Projekte'), shared: t('Geteilt mit mir'), archive: t('Archiviert'), trash: t('Papierkorb') };
export const dashTitle = (mode, label) => (label ? `${VIEW_TITLES[mode]} – ${label}` : VIEW_TITLES[mode]);

// Text der leeren Liste; create = Knopf zum Anlegen. hasOther: es gibt Archiviertes oder Gelöschtes.
export function emptyState(mode, filtering, hasOther) {
  if (filtering) return { text: t('Keine Projekte gefunden.'), create: false };
  if (mode === 'projects') {
    return { text: hasOther ? t('Keine aktiven Projekte.') : t('Du hast noch kein Projekt. Lege dein erstes an – oder lade über „Neues Projekt“ ein Zip hoch.'), create: true };
  }
  return { text: { shared: t('Noch keine Projekte mit dir geteilt.'), archive: t('Keine archivierten Projekte.'), trash: t('Der Papierkorb ist leer.') }[mode], create: false };
}

const fail = (title, e) => showMessage({ title, text: e.message });

function triggerDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  if (filename) a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function iconMarkup(name) {
  return `<svg class="ui-icon"><use href="#i-${name}"></use></svg>`;
}

// Only the desktop app (connected to a server) answers this; in the web UI it stays null.
let desktopInfo = null;
fetch('/api/desktop/info')
  .then((r) => (r.ok ? r.json() : null))
  .then((j) => (desktopInfo = j && j.desktop && j.connected ? { ...j, localOnly: j.localOnly || [] } : null))
  .catch(() => {});

export function setupProjectsView({ onOpenProject, currentUser }) {
  const view = document.getElementById('projects-view');
  const searchInput = document.getElementById('projects-search');
  const tabProjects = document.getElementById('tab-projects');
  const tabShared = document.getElementById('tab-shared');
  const tabArchive = document.getElementById('tab-archive');
  const tabTrash = document.getElementById('tab-trash');
  const tbody = document.getElementById('projects-table-body');
  const emptyEl = document.getElementById('projects-empty');
  const emptyNew = document.getElementById('projects-empty-new');
  const titleEl = document.getElementById('dash-title');
  const btnAllProjects = document.getElementById('btn-all-projects');
  const btnNewProject = document.getElementById('btn-new-project');
  const sortHeaders = document.querySelectorAll('#projects-table th.sortable');
  const copyDialogEl = document.getElementById('copy-project-dialog');
  const copyNameInput = document.getElementById('copy-project-name-input');
  const btnCloseCopy = document.getElementById('btn-close-copy-project');
  const btnCancelCopy = document.getElementById('btn-cancel-copy-project');
  const btnConfirmCopy = document.getElementById('btn-confirm-copy-project');
  let pendingCopySource = null;
  const selectAll = document.getElementById('projects-select-all');
  const bulkBar = document.getElementById('projects-bulk');
  const bulkCount = document.getElementById('projects-bulk-count');
  const bulkTrash = document.getElementById('bulk-trash');
  const bulkArchive = document.getElementById('bulk-archive');
  const bulkDownload = document.getElementById('bulk-download');
  const bulkLabels = document.getElementById('bulk-labels');
  const labelMenu = document.getElementById('label-menu');
  const labelsList = document.getElementById('labels-list');
  const labelForm = document.getElementById('label-form');
  const labelFormName = document.getElementById('label-form-name');
  const labelFormColors = document.getElementById('label-form-colors');
  const newMenu = document.getElementById('new-project-menu');
  const zipInput = document.getElementById('zip-input');

  let mode = 'projects'; // 'projects' | 'shared' | 'archive' | 'trash'
  let cache = { localProjects: [], trashedProjects: [], archivedProjects: [], labels: { labels: [], assign: {} }, labelColors: [] };
  const selected = new Set(); // Projektschlüssel: eigene = Ordnername, geteilte = Root-Pfad
  let labelFilter = null;
  let labelEditId = null; // null = neues Label
  let labelColor = null;
  let visibleKeys = [];
  const isShared = (p) => !!p.owner;
  const keyOf = (p) => p.key || (isShared(p) ? p.id : p.name);
  let sortKey = 'lastModified';
  let sortDir = -1; // -1 desc, 1 asc

  // Die Tab-Zeile liegt seit dem R1-Umbau in #editor-pane und damit in #main -
  // ausblenden von #main genügt, ein eigener Griff auf #tabbar-row entfällt.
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
    if (isVisible()) hide();
    else show();
  }

  async function refresh() {
    const data = await api.listProjects();
    cache = { localProjects: [], sharedProjects: [], trashedProjects: [], archivedProjects: [], labels: { labels: [], assign: {} }, labelColors: [], ...data };
    render();
  }

  const labelsOf = (p) => (cache.labels.assign[keyOf(p)] || []).map((id) => cache.labels.labels.find((l) => l.id === id)).filter(Boolean);

  function listForMode() {
    // Shared projects also belong under "Alle Projekte", flagged so they get owner-less actions.
    if (mode === 'projects') return [...cache.localProjects, ...(cache.sharedProjects || []).map((p) => ({ ...p, shared: true }))];
    if (mode === 'shared') return cache.sharedProjects || [];
    if (mode === 'archive') return cache.archivedProjects || [];
    return cache.trashedProjects;
  }

  function updateSortArrows() {
    sortHeaders.forEach((th) => {
      const arrow = th.querySelector('.sort-arrow');
      arrow.textContent = th.dataset.sort === sortKey ? (sortDir === 1 ? ' ▲' : ' ▼') : '';
      th.setAttribute('aria-sort', th.dataset.sort !== sortKey ? 'none' : sortDir === 1 ? 'ascending' : 'descending');
    });
  }

  function render() {
    const list = listForMode();
    const q = searchInput.value.trim().toLowerCase();
    let filtered = q ? list.filter((p) => p.name.toLowerCase().includes(q)) : list.slice();
    if (labelFilter) filtered = filtered.filter((p) => (cache.labels.assign[keyOf(p)] || []).includes(labelFilter));
    filtered.sort((a, b) => {
      if (sortKey === 'name') return sortDir * a.name.localeCompare(b.name);
      return sortDir * ((a.lastModified || 0) - (b.lastModified || 0));
    });
    updateSortArrows();

    tbody.innerHTML = '';
    emptyEl.classList.toggle('hidden', filtered.length > 0);
    const empty = emptyState(mode, !!(q || labelFilter), !!(cache.archivedProjects.length || cache.trashedProjects.length));
    document.getElementById('projects-empty-text').textContent = empty.text;
    emptyNew.classList.toggle('hidden', !empty.create);
    const activeLabel = cache.labels.labels.find((l) => l.id === labelFilter);
    titleEl.textContent = dashTitle(mode, activeLabel && activeLabel.name);

    visibleKeys = filtered.map(keyOf);
    const existing = new Set([...cache.localProjects, ...(cache.sharedProjects || []), ...cache.trashedProjects, ...(cache.archivedProjects || [])].map(keyOf));
    for (const k of [...selected]) if (!existing.has(k)) selected.delete(k);
    renderLabels();

    // R8: fünf Spalten — Auswahl, Titel, Eigentümer, Zuletzt geändert, Aktionen
    for (const p of filtered) {
      const tr = document.createElement('tr');

      const tdSelect = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(keyOf(p));
      cb.setAttribute('aria-label', t`${p.name} auswählen`);
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(keyOf(p));
        else selected.delete(keyOf(p));
        updateBulk();
      });
      tdSelect.appendChild(cb);
      tr.appendChild(tdSelect);

      const tdTitle = document.createElement('td');
      tdTitle.textContent = p.name;
      for (const l of labelsOf(p)) tdTitle.appendChild(chip(l));
      tdTitle.className = 'project-title';
      tdTitle.addEventListener('click', () => {
        if (mode !== 'projects' && mode !== 'shared') return;
        onOpenProject(p.id);
        hide();
      });
      tr.appendChild(tdTitle);

      const tdOwner = document.createElement('td');
      tdOwner.textContent = p.owner || (currentUser && currentUser.email) || t('ich');
      tr.appendChild(tdOwner);

      const tdModified = document.createElement('td');
      tdModified.textContent = formatLastModified(p.lastModified);
      tr.appendChild(tdModified);

      const tdActions = document.createElement('td');
      tdActions.className = 'project-actions';
      if (mode === 'projects' && !p.shared) {
        tdActions.appendChild(actionBtn(t('Öffnen'), 'primary', () => {
          onOpenProject(p.id);
          hide();
        }));
        if (desktopInfo) tdActions.appendChild(localOnlyBtn(p));
        tdActions.appendChild(iconBtn('edit', t('Umbenennen'), () => renameProject(p.name)));
        tdActions.appendChild(iconBtn('copy', t('Kopieren'), () => showCopyDialogFor(p.name)));
        tdActions.appendChild(iconBtn('download', t('Als .zip herunterladen'), () => triggerDownload(api.projectZipUrl(p.name))));
        tdActions.appendChild(iconBtn('file', t('PDF herunterladen'), () => downloadPdf(p.name)));
        tdActions.appendChild(iconBtn('archive', t('Archivieren'), () => archiveProject(p.name)));
        tdActions.appendChild(iconBtn('close', t('In Papierkorb'), () => trashProject(p.name), 'danger'));
      } else if (mode === 'shared' || p.shared) {
        // Owner's project: only open here; leaving is in the share dialog.
        tdActions.appendChild(actionBtn(t('Öffnen'), 'primary', () => {
          onOpenProject(p.id);
          hide();
        }));
      } else if (mode === 'archive') {
        tdActions.appendChild(actionBtn(t('Wiederherstellen'), 'primary', () => unarchiveProject(p.name)));
        tdActions.appendChild(iconBtn('close', t('In Papierkorb'), () => trashProject(p.name, 'archive'), 'danger'));
      } else {
        tdActions.appendChild(actionBtn(t('Wiederherstellen'), 'primary', () => restoreProject(p.name)));
        tdActions.appendChild(iconBtn('close', t('Endgültig löschen'), () => deletePermanently(p.name), 'danger'));
      }
      tdActions.appendChild(iconBtn('dots', t('Labels'), (e) => openLabelMenu([keyOf(p)], e.currentTarget)));
      addRowMenu(tdActions);
      tr.appendChild(tdActions);

      tbody.appendChild(tr);
    }
    updateBulk();
  }

  function chip(l) {
    const s = document.createElement('span');
    s.className = 'label-chip';
    s.textContent = l.name;
    s.title = l.name;
    s.style.background = l.color;
    return s;
  }

  // --- Mehrfachauswahl ---

  function updateBulk() {
    const sel = selected.size;
    bulkBar.classList.toggle('hidden', !sel);
    selectAll.checked = visibleKeys.length > 0 && visibleKeys.every((k) => selected.has(k));
    if (!sel) return labelMenuFromBulk && labelMenu.classList.add('hidden');
    const owned = ownedSelected().length > 0;
    bulkCount.textContent = t`${sel} ausgewählt`;
    bulkTrash.classList.toggle('hidden', mode === 'trash' || !owned);
    bulkArchive.classList.toggle('hidden', !owned);
    bulkArchive.textContent = mode === 'archive' || mode === 'trash' ? t('Wiederherstellen') : t('Archivieren');
    bulkDownload.classList.toggle('hidden', mode === 'archive' || mode === 'trash');
  }

  // Nur eigene Projekte (Ordnername) - geteilte sind Root-Pfade.
  const ownedSelected = () => [...selected].filter((k) => !k.startsWith('/') && !/^[A-Za-z]:/.test(k));

  async function bulkRun(failTitle, fn, names = ownedSelected()) {
    const errors = [];
    for (const n of names) {
      try {
        await fn(n);
      } catch (e) {
        errors.push(`${n}: ${e.message}`);
      }
    }
    selected.clear();
    await refresh();
    if (errors.length) await showMessage({ title: failTitle, text: errors.join('\n') });
  }

  bulkTrash.addEventListener('click', async () => {
    // Auswahl und Ansicht vor der Rückfrage festhalten.
    const names = ownedSelected();
    const from = mode === 'archive' ? 'archive' : undefined;
    const ok = await askConfirm({ title: t('In Papierkorb'), text: t`${names.length} Projekt(e) in den Papierkorb verschieben?`, okText: t('Verschieben'), danger: true });
    if (ok) bulkRun(t('Verschieben fehlgeschlagen'), (n) => api.trashProject(n, from), names);
  });
  bulkArchive.addEventListener('click', () => {
    if (mode === 'archive') bulkRun(t('Wiederherstellen fehlgeschlagen'), (n) => api.unarchiveProject(n));
    else if (mode === 'trash') bulkRun(t('Wiederherstellen fehlgeschlagen'), (n) => api.restoreProject(n));
    else bulkRun(t('Archivieren fehlgeschlagen'), (n) => api.archiveProject(n));
  });
  bulkDownload.addEventListener('click', () => {
    const keys = [...selected];
    triggerDownload(keys.length === 1 && ownedSelected().length === 1 ? api.projectZipUrl(keys[0]) : api.projectsZipUrl(keys));
  });
  bulkLabels.addEventListener('click', (e) => {
    e.stopPropagation();
    openLabelMenu([...selected], bulkLabels);
  });
  selectAll.addEventListener('change', () => {
    for (const k of visibleKeys) {
      if (selectAll.checked) selected.add(k);
      else selected.delete(k);
    }
    render();
  });

  // --- Labels ---

  let labelMenuFromBulk = false; // Zeilen-Menü darf beim Neu-Rendern offen bleiben
  function openLabelMenu(keys, anchor) {
    labelMenuFromBulk = anchor === bulkLabels;
    labelMenu.innerHTML = '';
    if (!cache.labels.labels.length) labelMenu.textContent = t('Noch keine Labels (links anlegen).');
    for (const l of cache.labels.labels) {
      const n = keys.filter((k) => (cache.labels.assign[k] || []).includes(l.id)).length;
      const row = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = n === keys.length;
      cb.indeterminate = n > 0 && n < keys.length;
      cb.addEventListener('change', async () => {
        try {
          cache.labels = await api.assignLabel(keys, l.id, cb.checked);
          render();
        } catch (e) {
          fail(t('Label nicht zugewiesen'), e);
        }
      });
      row.append(cb, chip(l));
      labelMenu.appendChild(row);
    }
    labelMenu.classList.remove('hidden');
    if (!anchor.offsetParent) anchor = anchor.parentElement; // Knopf steckt im ⋮-Menü (schmal)
    const r = anchor.getBoundingClientRect();
    const pr = labelMenu.offsetParent.getBoundingClientRect();
    labelMenu.style.top = `${r.bottom - pr.top + labelMenu.offsetParent.scrollTop}px`;
    labelMenu.style.left = '0px'; // erst die volle Breite messen, dann ins Fenster schieben
    labelMenu.style.left = `${Math.max(0, Math.min(r.left - pr.left, pr.width - labelMenu.offsetWidth - 8))}px`;
  }

  document.addEventListener('click', (e) => {
    if (!labelMenu.contains(e.target)) labelMenu.classList.add('hidden');
    if (!newMenu.contains(e.target) && e.target !== btnNewProject) newMenu.classList.add('hidden');
  });
  // Klick in der Menü-Checkbox rendert die Tabelle neu und entfernt das Ziel; Menü bleibt trotzdem offen.
  labelMenu.addEventListener('click', (e) => e.stopPropagation());

  function renderLabels() {
    labelsList.innerHTML = '';
    for (const l of cache.labels.labels) {
      const row = document.createElement('div');
      row.className = 'label-row' + (labelFilter === l.id ? ' active' : '');
      const b = document.createElement('button');
      b.className = 'dash-link';
      b.append(chip(l));
      b.title = t('Nach Label filtern');
      b.addEventListener('click', () => {
        labelFilter = labelFilter === l.id ? null : l.id;
        render();
      });
      const edit = document.createElement('button');
      edit.textContent = '✎';
      edit.title = t('Label bearbeiten');
      edit.addEventListener('click', () => showLabelForm(l));
      const del = document.createElement('button');
      del.textContent = '×';
      del.title = t('Label löschen');
      del.addEventListener('click', async () => {
        if (!(await askConfirm({ title: t('Label löschen'), text: t`Label "${l.name}" löschen?`, okText: t('Löschen'), danger: true }))) return;
        try {
          await api.deleteLabel(l.id);
          if (labelFilter === l.id) labelFilter = null;
          await refresh();
        } catch (e) {
          fail(t('Label nicht gelöscht'), e);
        }
      });
      row.append(b, edit, del);
      labelsList.appendChild(row);
    }
  }

  function showLabelForm(l) {
    labelEditId = l ? l.id : null;
    labelFormName.value = l ? l.name : '';
    labelColor = l ? l.color : cache.labelColors[0];
    labelFormColors.innerHTML = '';
    for (const c of cache.labelColors) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'label-swatch' + (c === labelColor ? ' active' : '');
      sw.style.background = c;
      sw.setAttribute('aria-label', c);
      sw.addEventListener('click', () => {
        labelColor = c;
        for (const o of labelFormColors.children) o.classList.toggle('active', o === sw);
      });
      labelFormColors.appendChild(sw);
    }
    labelForm.classList.remove('hidden');
    labelFormName.focus();
  }

  document.getElementById('btn-label-add').addEventListener('click', () => showLabelForm(null));
  document.getElementById('label-form-cancel').addEventListener('click', () => labelForm.classList.add('hidden'));
  labelForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = labelFormName.value;
      if (labelEditId) await api.updateLabel(labelEditId, { name, color: labelColor });
      else await api.addLabel(name, labelColor);
      labelForm.classList.add('hidden');
      await refresh();
    } catch (err) {
      fail(t('Label nicht gespeichert'), err);
    }
  });

  // Desktop app (#212): per-project opt-out of the sync with the server ("nur lokal").
  function localOnlyBtn(p) {
    const only = desktopInfo.localOnly.includes(p.id);
    const btn = actionBtn(only ? t('Nur lokal') : t('Sync an'), '', async () => {
      const csrf = (document.cookie.match(/(?:^|; )csrfToken=([^;]*)/) || [])[1] || '';
      try {
        const r = await fetch('/api/desktop/project-sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': decodeURIComponent(csrf) },
          body: JSON.stringify({ projectId: p.id, enabled: only }),
        });
        const data = r.ok ? null : await r.json().catch(() => ({}));
        if (data) throw new Error(data.error ? tServer(data.error) : `HTTP ${r.status}`);
        desktopInfo.localOnly = (await r.json()).localOnly;
        render();
      } catch (err) {
        fail(t('Synchronisierung nicht geändert'), err);
      }
    });
    btn.title = only ? t('Dieses Projekt wird nicht mit dem Server synchronisiert - klicken, um die Synchronisierung einzuschalten') : t('Wird mit dem Server synchronisiert - klicken für "nur lokal"');
    return btn;
  }

  function actionBtn(label, cls, onClick) {
    const btn = document.createElement('button');
    btn.textContent = label;
    if (cls) btn.className = cls;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  function iconBtn(icon, title, onClick, cls) {
    const btn = document.createElement('button');
    btn.innerHTML = iconMarkup(icon);
    btn.title = title;
    btn.setAttribute('aria-label', title);
    if (cls) btn.className = cls;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick(e);
    });
    return btn;
  }

  async function uploadZip(file) {
    if (!file) return;
    const wrap = document.getElementById('zip-progress-wrap');
    const bar = document.getElementById('zip-progress');
    const lbl = document.getElementById('zip-progress-label');
    const setPct = (p) => { bar.value = p; lbl.textContent = p >= 100 ? t('Wird entpackt…') : `${file.name}: ${p} %`; };
    setPct(0);
    wrap.classList.remove('hidden');
    try {
      const { projectId } = await api.uploadZip(file, setPct);
      await refresh();
      onOpenProject(projectId);
      hide();
    } catch (e) {
      fail(t('Zip-Upload fehlgeschlagen'), e);
    } finally {
      wrap.classList.add('hidden');
    }
  }

  // Gleiche Regel wie assertValidName auf dem Server.
  function nameError(value) {
    const name = value.trim();
    if (!name) return t('Projektname darf nicht leer sein.');
    if (name.length > 100) return t('Projektname ist zu lang (höchstens 100 Zeichen).');
    if (/[\\/:*?"<>|]/.test(name)) return t('Projektname enthält ungültige Zeichen (\\ / : * ? " < > |).');
    if (name.startsWith('.') || name.toLowerCase() === 'users') return t('Dieser Projektname ist reserviert (kein führender Punkt, nicht "users").');
    if (name.endsWith('.')) return t('Projektname darf nicht mit einem Punkt enden.');
    return '';
  }

  async function newProject() {
    newMenu.classList.add('hidden');
    const name = await askText({ title: t('Neues Projekt'), label: t('Name des neuen Projekts:'), validate: nameError, okText: t('Anlegen') });
    if (!name) return;
    try {
      const { projectId } = await api.createProject(name);
      await refresh();
      onOpenProject(projectId);
      hide();
    } catch (e) {
      fail(t('Fehler beim Anlegen'), e);
    }
  }

  async function renameProject(oldName) {
    const newName = await askText({ title: t('Projekt umbenennen'), label: t('Neuer Name:'), value: oldName, validate: (v) => (v === oldName ? '' : nameError(v)), okText: t('Umbenennen') });
    if (!newName || newName === oldName) return;
    try {
      await api.renameProject(oldName, newName);
      await refresh();
    } catch (e) {
      fail(t('Fehler beim Umbenennen'), e);
    }
  }

  // "Copy project" modal: name field pre-filled with
  // "<name> (Copy)", confirming navigates straight into the new project
  // instead of just refreshing the dashboard row.
  async function showCopyDialogFor(name) {
    // Frisch laden: der Aufruf aus dem Projektmenü kommt ohne aktuelle Übersicht.
    const data = await api.listProjects().catch(() => cache);
    const taken = ['localProjects', 'archivedProjects', 'trashedProjects'].flatMap((k) => (data[k] || []).map((p) => p.name));
    pendingCopySource = name;
    copyNameInput.value = copyName(name, taken);
    copyDialogEl.classList.remove('hidden');
    setTimeout(() => {
      copyNameInput.focus();
      copyNameInput.select();
    }, 0);
  }

  function hideCopyDialog() {
    copyDialogEl.classList.add('hidden');
    pendingCopySource = null;
  }

  async function confirmCopyDialog() {
    const newName = copyNameInput.value.trim();
    if (!newName || !pendingCopySource) return;
    copyNameInput.setCustomValidity(nameError(newName));
    if (!copyNameInput.reportValidity()) return;
    try {
      const { projectId } = await api.copyProject(pendingCopySource, newName);
      hideCopyDialog();
      onOpenProject(projectId);
      hide();
    } catch (e) {
      fail(t('Fehler beim Kopieren'), e);
    }
  }

  copyNameInput.addEventListener('input', () => copyNameInput.setCustomValidity(''));
  btnCloseCopy.addEventListener('click', hideCopyDialog);
  btnCancelCopy.addEventListener('click', hideCopyDialog);
  btnConfirmCopy.addEventListener('click', confirmCopyDialog);
  copyNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmCopyDialog();
  });

  async function downloadPdf(name) {
    try {
      const res = await fetch(api.projectPdfUrl(name));
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ? tServer(data.error) : t('PDF nicht verfügbar.'));
      }
      const blobUrl = URL.createObjectURL(await res.blob()); // einmal laden, nicht ein zweites Mal per Link
      triggerDownload(blobUrl, `${name}.pdf`);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
    } catch (e) {
      fail(t('Download fehlgeschlagen'), e);
    }
  }

  async function archiveProject(name) {
    try {
      await api.archiveProject(name);
      await refresh();
    } catch (e) {
      fail(t('Archivieren fehlgeschlagen'), e);
    }
  }

  async function unarchiveProject(name) {
    try {
      await api.unarchiveProject(name);
      await refresh();
    } catch (e) {
      fail(t('Wiederherstellen fehlgeschlagen'), e);
    }
  }

  async function trashProject(name, from) {
    if (!(await askConfirm({ title: t('In Papierkorb'), text: t`"${name}" in den Papierkorb verschieben?`, okText: t('Verschieben'), danger: true }))) return;
    try {
      await api.trashProject(name, from);
      await refresh();
    } catch (e) {
      fail(t('Verschieben fehlgeschlagen'), e);
    }
  }

  async function restoreProject(name) {
    try {
      await api.restoreProject(name);
      await refresh();
    } catch (e) {
      fail(t('Wiederherstellen fehlgeschlagen'), e);
    }
  }

  async function deletePermanently(name) {
    if (!(await askConfirm({ title: t('Endgültig löschen'), text: t`"${name}" endgültig und unwiderruflich löschen?`, okText: t('Löschen'), danger: true }))) return;
    try {
      await api.deleteProjectPermanently(name);
      await refresh();
    } catch (e) {
      fail(t('Löschen fehlgeschlagen'), e);
    }
  }

  function setMode(newMode) {
    mode = newMode;
    selected.clear();
    labelFilter = null;
    tabProjects.classList.toggle('active', mode === 'projects');
    tabShared.classList.toggle('active', mode === 'shared');
    tabArchive.classList.toggle('active', mode === 'archive');
    tabTrash.classList.toggle('active', mode === 'trash');
    render();
  }

  // Der frühere Toolbar-Button "Alle Projekte" ist im Redesign der Home-Button
  // links in der Menüleiste (R2/R3) und ruft show() über main.js auf.
  if (btnAllProjects) btnAllProjects.addEventListener('click', show);
  btnNewProject.addEventListener('click', () => newMenu.classList.toggle('hidden'));
  document.getElementById('btn-new-empty').addEventListener('click', newProject);
  emptyNew.addEventListener('click', newProject);
  document.getElementById('btn-new-zip').addEventListener('click', () => {
    newMenu.classList.add('hidden');
    zipInput.click();
  });
  zipInput.addEventListener('change', () => {
    const f = zipInput.files[0];
    zipInput.value = '';
    uploadZip(f);
  });
  searchInput.addEventListener('input', render);
  tabProjects.addEventListener('click', () => setMode('projects'));
  tabShared.addEventListener('click', () => setMode('shared'));
  tabArchive.addEventListener('click', () => setMode('archive'));
  tabTrash.addEventListener('click', () => setMode('trash'));
  sortHeaders.forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (sortKey === key) sortDir *= -1;
      else {
        sortKey = key;
        sortDir = key === 'name' ? 1 : -1;
      }
      render();
    });
  });

  return { show, hide, toggle, isVisible, refresh, showCopyDialogFor };
}
