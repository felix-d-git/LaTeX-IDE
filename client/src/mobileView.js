// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #269: Unter 800 px ist immer nur eine Ansicht sichtbar (files | code | pdf). Hier steht nur,
// welche; ob das überhaupt etwas bewirkt, entscheidet allein die Media-Query in style.css.
import { toggleDropdown } from './dropdown.js';
import { t } from './i18n.js';

export function showView(view) {
  const app = document.getElementById('app');
  if (!app?.dataset) return;
  app.dataset.view = view;
  for (const b of document.querySelectorAll('#view-switch button')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
}

// Offen UND in der gerade gezeigten Ansicht. Ein nur verdecktes Panel soll ein Umschalter zeigen, nicht schließen.
export const isShown = (el) => !el.classList.contains('hidden') && (el.checkVisibility?.({ visibilityProperty: true }) ?? true); // fehlt vor Safari 17.4

export function setupMobileView(rail) {
  for (const b of document.querySelectorAll('#view-switch button')) {
    b.addEventListener('click', () => {
      showView(b.dataset.view);
      // Eingeklappte Seitenleiste wäre eine leere Ansicht.
      if (b.dataset.view === 'files' && rail.isCollapsed()) rail.activate('pane-files');
    });
  }

  // Ein Panel geht auf (Leiste, Menü, Tastenkürzel, KI …) -> Ansicht „Dateien“; wird es geschlossen -> zurück zum Code.
  const sidebar = document.getElementById('sidebar');
  const observer = new MutationObserver((records) => {
    let opened = false;
    let closed = false;
    for (const { target, oldValue } of records) {
      const had = (c) => (oldValue || '').split(' ').includes(c);
      const has = (c) => target.classList.contains(c);
      if ((had('hidden') && !has('hidden')) || (had('is-collapsed') && !has('is-collapsed'))) opened = true;
      else if (!had('is-collapsed') && has('is-collapsed')) closed = true;
    }
    if (opened) showView('files');
    else if (closed && document.getElementById('app').dataset.view === 'files') showView('code');
  });
  for (const el of [sidebar, ...sidebar.querySelectorAll('.rail-pane')]) {
    observer.observe(el, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  }

  // Dashboard: Seitenleiste auf- und zuklappen
  const view = document.getElementById('projects-view');
  const menu = document.getElementById('btn-dash-menu');
  const setOpen = (on) => {
    view.classList.toggle('dash-open', on);
    menu.setAttribute('aria-expanded', String(on));
  };
  menu.addEventListener('click', () => setOpen(!view.classList.contains('dash-open')));
  document.getElementById('dash-sidebar').addEventListener('click', (e) => {
    if (e.target.closest('.dash-link')) setOpen(false);
  });
}

// Zeilenaktionen als ⋮-Menü. Die Einträge kommen aus den Knöpfen der Zeile, damit je Liste
// und Rolle genau dieselben Aktionen angeboten werden wie auf breiten Fenstern.
export function addRowMenu(cell) {
  const buttons = [...cell.children];
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'row-more';
  more.textContent = '⋮';
  more.setAttribute('aria-label', t('Aktionen'));
  more.setAttribute('aria-haspopup', 'true');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleDropdown(more, buttons.map((b) => ({ label: b.textContent.trim() || b.title, onClick: () => b.click() })), { align: 'right' });
  });
  cell.appendChild(more);
}
