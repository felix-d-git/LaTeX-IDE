// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Yellow bar at the top while the server is unreachable. × shrinks it to a
// thin strip at the very top edge (click the strip to expand again).
// Offline = any source says so: Yjs WebSocket ('collab'), HTTP answers ('http',
// the desktop app marks cached/local answers with X-Offline) or the browser itself ('browser').
import { t, tServer } from './i18n.js';

const sources = { collab: false, http: false, browser: false };
let minimized = false;

const el = document.createElement('div');
el.id = 'offline-banner';
el.className = 'hidden';
el.setAttribute('role', 'status');
el.innerHTML = '<span class="offline-banner-text"></span><button class="offline-banner-close">×</button>';
const closeBtn = el.querySelector('.offline-banner-close');
closeBtn.title = t('Hinweis verkleinern');
closeBtn.setAttribute('aria-label', t('Hinweis verkleinern'));
(document.getElementById?.('banners') || document.body).appendChild(el);

closeBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  minimized = true;
  render();
});
el.addEventListener('click', () => {
  if (!minimized) return;
  minimized = false;
  render();
});

// Desktop app: "might be outdated" hint (no connection at start), text comes from /api/desktop/info (#212).
let stale = '';
const textEl = el.querySelector('.offline-banner-text');
const defaultText = t('Offline – du arbeitest mit der lokalen Kopie. Änderungen werden beim Wiederverbinden zusammengeführt; Konflikte erscheinen im Review.');

function isOffline() {
  return Object.values(sources).some(Boolean);
}

function render() {
  textEl.textContent = stale ? tServer(stale) : defaultText;
  el.classList.toggle('hidden', !isOffline() && !stale);
  el.classList.toggle('minimized', minimized);
  el.title = minimized ? t('Offline – klicken zum Aufklappen') : '';
}

export const offlineBanner = {
  set(offline, source = 'collab') {
    if (sources[source] === offline) return;
    sources[source] = offline;
    if (!isOffline()) minimized = false; // next outage shows the full bar again
    render();
  },
  isOffline,
};

window.addEventListener('lide-offline', (e) => offlineBanner.set(e.detail, 'http'));

// Browser-Ereignisse: 'offline' zeigt sofort; 'online' heißt nur „Netz da“, deshalb erst
// entfernen, wenn der Server wieder antwortet (die anderen Quellen bleiben davon unberührt).
let desktop = false;
let attempt = 0; // ein neues Ereignis beendet ältere Versuche
async function probe(mine) {
  let ok = false;
  try {
    ok = (await fetch('/api/desktop/info', { cache: 'no-store' })).status < 500;
  } catch {}
  if (mine !== attempt) return;
  if (ok) offlineBanner.set(false, 'browser');
  else setTimeout(() => probe(mine), 3000)?.unref?.();
}
window.addEventListener('offline', () => {
  attempt++;
  // 100 % lokal (Server auf diesem Rechner, keine Desktop-App): fehlendes Netz ist egal.
  if (!desktop && ['localhost', '127.0.0.1'].includes(globalThis.location?.hostname)) return;
  offlineBanner.set(true, 'browser');
});
window.addEventListener('online', () => probe(++attempt));

async function pollStale() {
  let j = null;
  try {
    const r = await fetch('/api/desktop/info');
    j = r.ok ? await r.json().catch(() => null) : null;
  } catch {
    return setTimeout(pollStale, 5000)?.unref?.(); // desktop proxy briefly away: try again (unref: Node tests must not hang)
  }
  if (!j || !j.desktop) return; // web UI: no polling
  desktop = true;
  const next = j.staleNotice || '';
  if (next !== stale) {
    stale = next;
    if (!stale) minimized = false;
    render();
  }
  setTimeout(pollStale, 5000)?.unref?.();
}
pollStale();
