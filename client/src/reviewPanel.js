// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { listChanges, acceptChange, rejectChange, onReviewChanged } from './trackChanges.js';
import { listConflicts, resolveConflict } from './collab.js';
import { t } from './i18n.js';
import { isShown, showView } from './mobileView.js';

function snippetOf(text, max = 80) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

export function setupReviewPanel({ editorMgr, getActivePath }) {
  const panel = document.getElementById('review-panel');
  const fileLabel = document.getElementById('review-file-label');
  const list = document.getElementById('review-list');
  const emptyEl = document.getElementById('review-empty');
  const btnToggle = document.getElementById('btn-review');
  const btnClose = document.getElementById('btn-close-review');

  function isOpen() {
    return !panel.classList.contains('hidden');
  }

  function show() {
    showView('files');
    panel.classList.remove('hidden');
    render();
  }

  function hide() {
    panel.classList.add('hidden');
  }

  function toggle() {
    if (isShown(panel)) hide();
    else show();
  }

  function render() {
    const path = getActivePath();
    fileLabel.textContent = path ? path.split('/').pop() : '';
    fileLabel.title = path || '';
    list.innerHTML = '';

    if (!path) {
      emptyEl.textContent = t('Keine Datei geöffnet.');
      emptyEl.classList.remove('hidden');
      return;
    }

    // Offline conflicts first: both versions were merged in, the lines need a human look.
    const conflicts = listConflicts(path);
    for (const c of conflicts) {
      const doc = editorMgr.view.state.doc;
      const l1 = doc.lineAt(Math.min(c.from, doc.length)).number;
      const l2 = doc.lineAt(Math.min(c.to, doc.length)).number;
      const el = document.createElement('div');
      el.className = 'review-item type-conflict';
      const type = document.createElement('div');
      type.className = 'review-item-type';
      const range = l1 === l2 ? l1 : `${l1}–${l2}`;
      type.textContent = t`⚠ Konflikt · Zeile ${range}`;
      const text = document.createElement('div');
      text.className = 'review-item-text';
      text.textContent = t('Du hast hier offline geändert, während jemand anderes dieselben Zeilen bearbeitet hat. Beide Änderungen wurden zusammengeführt – bitte prüfen.');
      const actions = document.createElement('div');
      actions.className = 'review-item-actions';
      const doneBtn = document.createElement('button');
      doneBtn.textContent = t('Erledigt');
      doneBtn.className = 'primary';
      doneBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        resolveConflict(path, c.id);
      });
      actions.appendChild(doneBtn);
      el.append(type, text, actions);
      el.addEventListener('click', () => editorMgr.jumpToRange(c.from, c.to));
      list.appendChild(el);
    }

    const items = listChanges(path);
    emptyEl.classList.toggle('hidden', items.length + conflicts.length > 0);
    if (items.length === 0) {
      emptyEl.textContent = t('Keine nachverfolgten Änderungen in dieser Datei.');
      return;
    }

    for (const item of items) {
      const el = document.createElement('div');
      el.className = `review-item type-${item.type}`;
      el.dataset.tcId = item.id;

      const type = document.createElement('div');
      type.className = 'review-item-type';
      type.textContent = `${item.type === 'insert' ? t('+ Einfügung') : t('– Löschung')}${item.user ? ' · ' + item.user.name : ''}`;
      el.appendChild(type);

      const text = document.createElement('div');
      text.className = 'review-item-text';
      text.textContent = snippetOf(item.text) || t('(leer)');
      el.appendChild(text);

      const actions = document.createElement('div');
      actions.className = 'review-item-actions';
      const acceptBtn = document.createElement('button');
      acceptBtn.textContent = t('Annehmen');
      acceptBtn.className = 'primary';
      acceptBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        acceptChange(path, item.id);
      });
      const rejectBtn = document.createElement('button');
      rejectBtn.textContent = t('Ablehnen');
      rejectBtn.className = 'danger';
      rejectBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        rejectChange(path, item.id);
      });
      actions.appendChild(acceptBtn);
      actions.appendChild(rejectBtn);
      if (!editorMgr.view.state.readOnly) el.appendChild(actions);

      el.addEventListener('click', () => {
        editorMgr.jumpToRange(item.from, item.to);
      });
      list.appendChild(el);
    }
  }

  function highlight(id) {
    if (!isShown(panel)) show();
    render();
    const node = list.querySelector(`[data-tc-id="${id}"]`);
    if (!node) return;
    node.classList.add('highlighted');
    node.scrollIntoView({ block: 'nearest' });
    setTimeout(() => node.classList.remove('highlighted'), 1500);
  }

  onReviewChanged((p) => {
    if (isOpen() && p === getActivePath()) render();
  });
  btnToggle.addEventListener('click', toggle);
  btnClose.addEventListener('click', hide);

  return { show, hide, toggle, isOpen, render, highlight };
}
