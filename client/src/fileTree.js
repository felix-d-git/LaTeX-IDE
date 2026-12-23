// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { openDropdownAt } from './dropdown.js';
import { withPid } from './api.js';
import { t } from './i18n.js';

// Mehrfachauswahl (Strg/Cmd+Klick): bleibt über Neu-Rendern erhalten, bis ein
// normaler Klick sie aufhebt oder das Löschen durch ist.
const selected = new Set();

function clearSelection(container) {
  selected.clear();
  container.querySelectorAll('.tree-row.selected').forEach((r) => r.classList.remove('selected'));
}

// Ist ein Ordner und ein Kind darin gewählt, reicht der Ordner.
function selectedRoots() {
  return [...selected].filter((p) => ![...selected].some((q) => q !== p && p.startsWith(q + '/')));
}

async function deleteSelected(container, ctx) {
  if (selected.size && ctx.onDeleteMany && (await ctx.onDeleteMany(selectedRoots()))) clearSelection(container);
}

// Zwischenablage des Baums (#294): { path, cut }, gilt nur im selben Projekt.
let clipboard = null;

// beim Projektwechsel: gleichnamige Pfade im neuen Projekt dürfen nicht markiert oder einfügbar bleiben
export function resetTreeSelection() {
  selected.clear();
  clipboard = null;
}

async function paste(dir, ctx) {
  const item = clipboard;
  if (!item) return;
  if (!item.cut) return ctx.onCopy(item.path, dir);
  if (dirnameOf(item.path) === dir) return; // liegt schon dort
  if ((await ctx.onMove(item.path, dir)) && clipboard === item) clipboard = null;
}

const pasteItem = (dir, ctx) => ({ label: t('Hier einfügen'), write: true, disabled: !clipboard, onClick: () => paste(dir, ctx) });

function pruneSelection(tree) {
  const live = new Set();
  const walk = (ns) => ns.forEach((n) => { live.add(n.path); if (n.children) walk(n.children); });
  walk(tree);
  for (const p of [...selected]) if (!live.has(p)) selected.delete(p);
}

// --- Tastatur (#268): ARIA-Tree mit Roving Tabindex ---

// rows: sichtbare Zeilen { level, expanded: true|false bei Ordnern, null bei Dateien }.
// → { focus: index } | { click: true } | {} (nichts zu tun) | null (Taste gehört nicht dem Baum)
export function treeKey(key, rows, i) {
  const row = rows[i];
  const to = (j) => (j >= 0 && j < rows.length ? { focus: j } : {});
  if (key === 'ArrowDown') return to(i + 1);
  if (key === 'ArrowUp') return to(i - 1);
  if (key === 'Home') return to(0);
  if (key === 'End') return to(rows.length - 1);
  if (key === 'Enter' || key === ' ') return { click: true };
  if (key === 'ArrowRight') {
    if (row.expanded === false) return { click: true };
    return row.expanded && rows[i + 1]?.level > row.level ? to(i + 1) : {};
  }
  if (key === 'ArrowLeft') {
    if (row.expanded) return { click: true };
    for (let j = i - 1; j >= 0; j--) if (rows[j].level < row.level) return to(j);
    return {};
  }
  return null;
}

// wanted, sonst die nächste noch vorhandene Zeile darunter, sonst darüber, sonst die erste.
export function nearestPath(before, wanted, after) {
  const has = new Set(after);
  if (has.has(wanted)) return wanted;
  const i = before.indexOf(wanted);
  if (i !== -1) {
    const near = [...before.slice(i + 1), ...before.slice(0, i).reverse()].find((p) => has.has(p));
    if (near !== undefined) return near;
  }
  return after[0];
}

const allRows = (container) => [...container.querySelectorAll('.tree-row')];
const visibleRows = (container) => allRows(container).filter((r) => !r.closest('.tree-children[hidden]'));

function setTabStop(container, row) {
  for (const r of allRows(container)) r.tabIndex = r === row ? 0 : -1;
}

function focusRow(container, path) {
  const rows = visibleRows(container);
  (rows.find((r) => r.dataset.path === path) || rows.find((r) => r.tabIndex === 0))?.focus();
}

// vor dem Neuaufbau nach Umbenennen: der Fokus folgt dem neuen Pfad
export function treeRenamed(container, from, to) {
  for (const r of allRows(container)) {
    const p = r.dataset.path;
    if (p === from || p.startsWith(from + '/')) r.dataset.path = to + p.slice(from.length);
  }
}

function onTreeKey(e, container) {
  const row = e.target;
  if (!row.classList?.contains('tree-row') || e.ctrlKey || e.metaKey || e.altKey) return; // z. B. Eingabefelder
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    e.preventDefault();
    row.openMenuByKey();
    return;
  }
  if (e.shiftKey) return;
  const rows = visibleRows(container);
  const state = rows.map((r) => {
    const expanded = r.getAttribute('aria-expanded');
    return { level: Number(r.getAttribute('aria-level')), expanded: expanded === null ? null : expanded === 'true' };
  });
  const action = treeKey(e.key, state, rows.indexOf(row));
  if (!action) return;
  e.preventDefault();
  if (action.click) row.click();
  else if (action.focus !== undefined) rows[action.focus].focus();
}

export function renderTree(container, tree, ctx) {
  pruneSelection(tree);
  const before = visibleRows(container);
  const beforePaths = before.map((r) => r.dataset.path);
  // Fokus nur wiederherstellen, wenn er vorher im Baum war (nie aus dem Editor holen)
  const focused = container.contains(document.activeElement) ? document.activeElement.closest('.tree-row')?.dataset.path : undefined;
  const lastStop = before.find((r) => r.tabIndex === 0)?.dataset.path;
  container.innerHTML = '';
  container.setAttribute('role', 'tree');
  container.setAttribute('aria-label', t('Dateibaum'));
  container.appendChild(renderNodes(tree, ctx, container));
  const rows = visibleRows(container);
  const paths = rows.map((r) => r.dataset.path);
  const wanted = focused ?? (paths.includes(ctx.activePath) ? ctx.activePath : lastStop);
  const stopPath = nearestPath(beforePaths, wanted, paths);
  const stop = rows.find((r) => r.dataset.path === stopPath);
  setTabStop(container, stop);
  if (focused !== undefined) stop?.focus();
  container.onfocusin = (e) => {
    const row = e.target.closest('.tree-row');
    if (row) setTabStop(container, row);
  };
  setupRootDrop(container, ctx);
  // Rechtsklick ins Leere: in die Projektwurzel einfügen.
  container.oncontextmenu = ctx.onCopy
    ? (e) => {
      if (!clipboard || document.body.classList.contains('role-reviewer')) return;
      e.preventDefault();
      openDropdownAt(e.clientX, e.clientY + 18, [pasteItem('', ctx)], { className: 'context-menu' });
    }
    : null;
  if (ctx.onDeleteMany) container.tabIndex = -1; // damit die Entf-Taste hier ankommt
  container.onkeydown = (e) => {
    if (e.key === 'Delete' && ctx.onDeleteMany && selected.size) { e.preventDefault(); deleteSelected(container, ctx); }
    else onTreeKey(e, container);
  };
}

function dirnameOf(relPath) {
  const i = relPath.lastIndexOf('/');
  return i === -1 ? '' : relPath.slice(0, i);
}

function basenameOf(relPath) {
  const i = relPath.lastIndexOf('/');
  return i === -1 ? relPath : relPath.slice(i + 1);
}

function joinPath(dir, name) {
  return dir ? `${dir}/${name}` : name;
}

// R4: Zeilenhöhe 28, Pitch 32 (4px margin-bottom), Icon 20px + 4px Abstand,
// 32px rechts dauerhaft für den ⋮-Button freigehalten, damit der Name beim
// Auswählen nicht springt.
function renderNodes(nodes, ctx, container, level = 1) {
  const wrap = document.createElement('div');
  for (const [index, node] of nodes.entries()) {
    const el = document.createElement('div');
    el.className = 'tree-node';

    const row = document.createElement('div');
    row.className = 'tree-row';
    row.dataset.path = node.path;
    row.tabIndex = -1;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', String(level));
    row.setAttribute('aria-posinset', String(index + 1));
    row.setAttribute('aria-setsize', String(nodes.length));
    row.setAttribute('aria-selected', String(node.path === ctx.activePath));
    if (node.path === ctx.activePath) row.classList.add('active');
    if (node.path === ctx.mainFile) row.classList.add('main-file');
    if (ctx.onDeleteMany) {
      if (selected.has(node.path)) row.classList.add('selected');
      // zuerst registriert: Strg/Cmd+Klick wählt nur aus, alles andere hebt die Auswahl auf
      row.addEventListener('click', (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.stopImmediatePropagation();
          if (selected.delete(node.path)) row.classList.remove('selected');
          else { selected.add(node.path); row.classList.add('selected'); }
        } else if (selected.size) clearSelection(container);
      });
    }

    const details = document.createElement('div');
    details.className = 'tree-entity-details';

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.innerHTML = iconMarkup(node.type === 'dir' ? 'chevron-down' : fileIcon(node.name));
    details.appendChild(icon);

    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = node.name + (node.path === ctx.mainFile ? '  ★' : '') + (node.deleted ? t(' (gelöscht)') : '');
    if (node.deleted) row.classList.add('tree-deleted');
    label.title = node.name;
    // sonst läse der Screenreader den „Aktionen“-Knopf als Teil des Namens vor
    row.setAttribute('aria-label', node.name + (node.path === ctx.mainFile ? t(', Hauptdatei') : '') + (node.deleted ? t(' (gelöscht)') : ''));
    details.appendChild(label);
    row.appendChild(details);

    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'tree-menu-btn';
    menuBtn.tabIndex = -1; // per Tastatur: Umschalt+F10 / Kontextmenü-Taste auf der Zeile
    menuBtn.innerHTML = iconMarkup('dots');
    menuBtn.title = t('Aktionen');
    menuBtn.onclick = (e) => {
      e.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      openNodeMenu(rect.left, rect.bottom, node, ctx, container);
    };
    row.appendChild(menuBtn);
    row.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openNodeMenu(e.clientX, e.clientY + 18, node, ctx, container);
    };
    row.openMenuByKey = () => {
      const rect = row.getBoundingClientRect();
      openNodeMenu(rect.left + 24, rect.bottom, node, ctx, container, true);
    };

    // historyView.js reuses this renderer for its read-only snapshot tree
    // (no onMove in its ctx) - only make rows draggable where moving is
    // actually wired up.
    if (ctx.onMove) {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        e.stopPropagation();
        e.dataTransfer.setData(MOVE_MIME, node.path);
        e.dataTransfer.effectAllowed = 'move';
      });
    }

    el.appendChild(row);

    if (node.type === 'dir') {
      const childrenWrap = document.createElement('div');
      childrenWrap.className = 'tree-children';
      childrenWrap.setAttribute('role', 'group');
      childrenWrap.appendChild(renderNodes(node.children, ctx, container, level + 1));
      let expanded = true;
      row.setAttribute('aria-expanded', 'true');
      row.addEventListener('click', () => {
        expanded = !expanded;
        icon.innerHTML = iconMarkup(expanded ? 'chevron-down' : 'chevron-right');
        childrenWrap.hidden = !expanded;
        row.setAttribute('aria-expanded', String(expanded));
        // die Tab-Stelle darf nicht in einem zugeklappten Ordner liegen
        if (!expanded && allRows(childrenWrap).some((r) => r.tabIndex === 0)) setTabStop(container, row);
      });
      setupDropTarget(row, node.path, ctx);
      el.appendChild(childrenWrap);
    } else {
      row.addEventListener('click', () => ctx.onOpen(node.path));
      if (node.name.toLowerCase().endsWith('.tex')) {
        row.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          ctx.onSetMain(node.path);
        });
        row.title = t('Doppelklick: als Hauptdatei setzen');
      }
    }
    wrap.appendChild(el);
  }
  return wrap;
}

function iconMarkup(name) {
  return `<svg class="ui-icon"><use href="#i-${name}"></use></svg>`;
}

function fileIcon(name) {
  if (/\.(png|jpe?g|gif|bmp|svg|webp)$/i.test(name)) return 'image';
  return 'file';
}

// --- Kontextmenü (R4: min-width 160 statt der 240 der Toolbar-Menüs) ---

function openNodeMenu(x, y, node, ctx, container, byKey) {
  const isDir = node.type === 'dir';
  const items = [];
  if (ctx.onRename) items.push({ write: true, label: t('Umbenennen'), onClick: () => ctx.onRename(node.path, isDir, node.name) });
  if (!isDir) {
    items.push({
      label: t('Herunterladen'),
      icon: 'download',
      onClick: () => {
        const a = document.createElement('a');
        a.href = withPid(`/api/raw?path=${encodeURIComponent(node.path)}`);
        a.download = node.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      },
    });
  }
  if (!isDir && ctx.onSetMain && node.name.toLowerCase().endsWith('.tex')) {
    items.push({ type: 'divider', write: true });
    items.push({
      write: true,
      label: t('Als Hauptdatei setzen'),
      checked: node.path === ctx.mainFile,
      onClick: () => ctx.onSetMain(node.path),
    });
  }
  if (ctx.onCopy) {
    const own = dirnameOf(node.path);
    items.push({ type: 'divider' });
    items.push({ label: t('Duplizieren'), write: true, onClick: () => ctx.onCopy(node.path, own) });
    items.push({ label: t('Ausschneiden'), write: true, onClick: () => { clipboard = { path: node.path, cut: true }; } });
    items.push({ label: t('Kopieren'), write: true, icon: 'copy', onClick: () => { clipboard = { path: node.path, cut: false }; } });
    items.push(pasteItem(isDir ? node.path : own, ctx));
  }
  if (ctx.onDelete) {
    items.push({ type: 'divider', write: true });
    if (ctx.onDeleteMany && selected.size > 1 && selected.has(node.path)) {
      items.push({ write: true, label: t`${selected.size} Einträge löschen`, icon: 'close', onClick: () => deleteSelected(container, ctx) });
    } else {
      items.push({ write: true, label: t('Löschen'), icon: 'close', onClick: () => ctx.onDelete(node.path, isDir) });
    }
  }
  if (ctx.onCreateFile) {
    // Bei Dateien im Elternordner anlegen.
    const dir = isDir ? node.path : node.path.split('/').slice(0, -1).join('/');
    items.push({ type: 'divider', write: true });
    items.push({ write: true, label: t('Neue Datei'), icon: 'note-add', onClick: () => ctx.onCreateFile(dir) });
    items.push({ write: true, label: t('Neuer Ordner'), icon: 'folder-add', onClick: () => ctx.onCreateFolder(dir) });
    if (ctx.onUploadHere) items.push({ write: true, label: t('Hochladen'), icon: 'upload', onClick: () => ctx.onUploadHere(dir) });
  }
  if (items.length === 0) return;
  const onClose = container.contains(document.activeElement) ? () => focusRow(container, node.path) : undefined;
  const menu = openDropdownAt(x, y, items, { className: 'context-menu', onClose });
  // die Kontextmenü-Taste löst beim Loslassen sonst noch das Browser-Menü aus
  menu.addEventListener('contextmenu', (e) => e.preventDefault());
  if (!byKey) return;
  // ausgeblendete Einträge (Nur-Lesen) nehmen keinen Fokus an
  for (const item of menu.querySelectorAll('.ui-dropdown-item')) {
    item.focus();
    if (document.activeElement === item) break;
  }
}

// --- Drag & drop: internal move (tree -> tree) and upload from the OS ---
//
// Every row is draggable and carries its own path under a custom MIME type;
// drop targets (folders + tree root) check for that type first and treat it
// as an internal move, falling back to the OS-file-upload path (walked via
// DataTransferItem.webkitGetAsEntry(), Chromium/Firefox) otherwise.

const MOVE_MIME = 'application/x-latex-ide-move';

function setupDropTarget(row, dirPath, ctx) {
  row.addEventListener('dragover', (e) => {
    e.preventDefault();
    row.classList.add('drop-target');
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    row.classList.remove('drop-target');
    row.closest('#file-tree')?.classList.remove('drop-target-root');
    handleDrop(e.dataTransfer, dirPath, ctx);
  });
}

function setupRootDrop(container, ctx) {
  container.ondragover = (e) => {
    e.preventDefault();
    container.classList.add('drop-target-root');
  };
  container.ondragleave = (e) => {
    if (e.target === container) container.classList.remove('drop-target-root');
  };
  container.ondrop = (e) => {
    e.preventDefault();
    container.classList.remove('drop-target-root');
    handleDrop(e.dataTransfer, '', ctx);
  };
}

async function handleDrop(dataTransfer, targetDir, ctx) {
  const movedPath = dataTransfer.getData(MOVE_MIME);
  if (movedPath && ctx.onMove) {
    // gleicher Ort / in sich selbst: nichts tun (sonst schließt moveTreeNode den Tab)
    if (dirnameOf(movedPath) === targetDir || targetDir === movedPath || targetDir.startsWith(movedPath + '/')) return;
    await ctx.onMove(movedPath, targetDir);
    return;
  }
  const entries = await collectDroppedFiles(dataTransfer);
  if (entries.length === 0) return;
  await ctx.onUploadFiles(targetDir, entries);
}

function readEntryRecursively(entry, prefix) {
  return new Promise((resolve) => {
    if (entry.isFile) {
      entry.file((file) => resolve([{ relPath: joinPath(prefix, entry.name), file }]));
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const all = [];
      const readBatch = () => {
        reader.readEntries(async (batch) => {
          if (batch.length === 0) {
            const nested = await Promise.all(all);
            resolve(nested.flat());
            return;
          }
          for (const child of batch) {
            all.push(readEntryRecursively(child, joinPath(prefix, entry.name)));
          }
          readBatch();
        });
      };
      readBatch();
    } else {
      resolve([]);
    }
  });
}

async function collectDroppedFiles(dataTransfer) {
  const items = dataTransfer.items;
  if (items && items.length && typeof items[0].webkitGetAsEntry === 'function') {
    const groups = [];
    for (const item of items) {
      // webkitGetAsEntry() can return null even for a real file item (seen e.g.
      // with programmatically-injected drops) - fall back to getAsFile() per
      // item instead of silently losing that file.
      const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
      if (entry) {
        groups.push(readEntryRecursively(entry, ''));
      } else {
        const file = item.getAsFile && item.getAsFile();
        if (file) groups.push(Promise.resolve([{ relPath: file.name, file }]));
      }
    }
    const nested = await Promise.all(groups);
    return nested.flat();
  }
  return Array.from(dataTransfer.files || []).map((file) => ({ relPath: file.name, file }));
}

export { dirnameOf, basenameOf, joinPath };
