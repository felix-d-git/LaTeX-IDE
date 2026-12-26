// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { api } from './api.js';
import { t } from './i18n.js';

export function setupWordCountDialog({ getTexts }) {
  const modal = document.getElementById('word-count-dialog');
  const body = document.getElementById('word-count-body');
  const btnClose = document.getElementById('btn-close-word-count');

  async function show() {
    modal.classList.remove('hidden');
    body.textContent = t('Wird geladen…');
    try {
      const stats = await api.getWordCount(getTexts());
      body.innerHTML = '';
      const rows = [
        [t('Wörter gesamt'), stats.words],
        [t('Überschriften'), stats.headers],
        [t('Formeln im Text'), stats.mathInline],
        [t('Abgesetzte Formeln'), stats.mathDisplay],
      ];
      for (const [label, value] of rows) {
        const row = document.createElement('div');
        row.className = 'word-count-row';
        const l = document.createElement('span');
        l.textContent = label;
        const v = document.createElement('span');
        v.textContent = value;
        row.appendChild(l);
        row.appendChild(v);
        body.appendChild(row);
      }
    } catch (e) {
      body.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'word-count-error';
      p.textContent = e.message;
      body.appendChild(p);
    }
  }

  function hide() {
    modal.classList.add('hidden');
  }

  btnClose.addEventListener('click', hide);
  return { show, hide };
}
