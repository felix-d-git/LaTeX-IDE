// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Textsuche in der PDF-Ansicht (#294) über getTextContent; der Viewer hat keine pdf.js-Textebene,
// die Treffer werden als Kästchen auf die Seiten gelegt.

// Text einer Seite am Stück; starts[i] = Anfang von items[i] darin.
export function buildPageText(items) {
  let text = '';
  const starts = items.map((it) => {
    const start = text.length;
    text += it.str + (it.hasEOL ? ' ' : '');
    return start;
  });
  return { text, starts };
}

// → [[von, bis]], ohne Groß-/Kleinschreibung; Leerraum in der Anfrage passt auf beliebigen Leerraum.
// ponytail: am Zeilenende getrennte Wörter (Silbentrennung) werden nicht zusammengesetzt.
export function findMatches(text, query) {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'giu');
  return [...text.matchAll(re)].map((m) => [m.index, m.index + m[0].length]);
}

// Treffer → Stücke je Textelement: { i, a, b } (Zeichenbereich in items[i].str).
export function matchParts(items, starts, [from, to]) {
  const parts = [];
  items.forEach((it, i) => {
    const a = Math.max(0, from - starts[i]);
    const b = Math.min(it.str.length, to - starts[i]);
    if (a < b) parts.push({ i, a, b });
  });
  return parts;
}

export function setupPdfSearch(viewer) {
  const $ = (id) => document.getElementById(id);
  const bar = $('pdf-search');
  const input = $('pdf-search-input');
  const count = $('pdf-search-count');
  const cache = new WeakMap(); // Dokument -> Promise der Seitentexte
  let doc = null; // Dokument, zu dem matches gehören
  let pages = [];
  let matches = []; // { page, range }
  let index = -1;
  let token = 0;
  let measure;

  const isOpen = () => !bar.classList.contains('hidden');

  function textOf(d) {
    if (!cache.has(d)) {
      cache.set(d, (async () => {
        const out = [];
        for (let n = 1; n <= d.numPages; n++) {
          const page = await d.getPage(n);
          const { items, styles } = await page.getTextContent();
          out.push({ page, items, styles, ...buildPageText(items) });
        }
        return out;
      })());
    }
    return cache.get(d);
  }

  function clearMarks() {
    document.querySelectorAll('.pdf-search-hit').forEach((e) => e.remove());
  }

  function draw() {
    clearMarks();
    count.textContent = input.value.trim() && doc ? `${index + 1} / ${matches.length}` : '';
    measure ||= document.createElement('canvas').getContext('2d');
    const scale = viewer.getScale();
    let current = null;
    matches.forEach((m, k) => {
      const wrapper = viewer.getPageElement(m.page);
      if (!wrapper) return;
      const { page, items, styles, starts } = pages[m.page - 1];
      const viewport = page.getViewport({ scale });
      for (const { i, a, b } of matchParts(items, starts, m.range)) {
        const it = items[i];
        const [x, y] = viewport.convertToViewportPoint(it.transform[4], it.transform[5]);
        const h = (it.height || Math.hypot(it.transform[2], it.transform[3])) * scale;
        // ponytail: Buchstabenbreiten geschätzt (Ersatzschrift, auf die Elementbreite skaliert), gedrehter Text bleibt ungenau.
        measure.font = `100px ${styles[it.fontName]?.fontFamily || 'sans-serif'}`;
        const part = (end) => (it.width * scale * measure.measureText(it.str.slice(0, end)).width) / (measure.measureText(it.str).width || 1);
        const hit = document.createElement('div');
        hit.className = 'pdf-search-hit' + (k === index ? ' current' : '');
        Object.assign(hit.style, { left: `${x + part(a)}px`, top: `${y - h * 0.85}px`, width: `${part(b) - part(a)}px`, height: `${h * 1.1}px` });
        wrapper.appendChild(hit);
        if (k === index) current ||= hit;
      }
    });
    return current;
  }

  const show = () => draw()?.scrollIntoView({ block: 'center', inline: 'nearest' });

  // Neu suchen; scroll=false lässt die Ansicht stehen (nach dem Kompilieren).
  async function search(scroll = true) {
    const my = ++token;
    doc = null;
    matches = [];
    index = -1;
    draw();
    const d = viewer.getDocument();
    if (!d || !input.value.trim()) return;
    let found;
    try {
      found = await textOf(d);
    } catch {
      return; // Dokument inzwischen ersetzt: refresh() sucht im neuen
    }
    if (my !== token || d !== viewer.getDocument()) return;
    doc = d;
    pages = found;
    matches = pages.flatMap((p, n) => findMatches(p.text, input.value).map((range) => ({ page: n + 1, range })));
    index = matches.length ? Math.max(0, matches.findIndex((m) => m.page >= viewer.getCurrentPage())) : -1;
    if (scroll) show();
    else draw();
  }

  function step(delta) {
    if (!doc || doc !== viewer.getDocument()) return search();
    if (!matches.length) return;
    index = (index + delta + matches.length) % matches.length;
    show();
  }

  function close() {
    token++;
    doc = null;
    matches = [];
    pages = [];
    index = -1;
    clearMarks();
    bar.classList.add('hidden');
  }

  // false: hier gibt es nichts zu durchsuchen (kein PDF oder native Ansicht).
  function open() {
    if (viewer.isNative() || !viewer.getDocument()) return false;
    const was = isOpen();
    bar.classList.remove('hidden');
    input.focus();
    input.select();
    if (!was) search();
    return true;
  }

  // Der Viewer hat neu gezeichnet, das PDF ersetzt oder entfernt.
  function refresh() {
    if (!isOpen()) return;
    if (viewer.isNative() || !viewer.getCurrentPath()) return close();
    if (doc && doc === viewer.getDocument()) draw();
    else search(false);
  }

  input.addEventListener('input', () => search());
  $('pdf-search-prev').addEventListener('click', () => step(-1));
  $('pdf-search-next').addEventListener('click', () => step(1));
  $('pdf-search-close').addEventListener('click', close);
  $('pdf-search-btn').addEventListener('click', () => (isOpen() ? close() : open()));
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    step(e.shiftKey ? -1 : 1);
  });
  $('pdf-pane').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen() && !e.defaultPrevented) {
      e.preventDefault();
      close();
      $('pdf-container').focus();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && e.target.tagName === 'INPUT') {
      // In Eingabefeldern greift der globale Hotkey nicht, sonst käme die Browsersuche.
      if (open()) e.preventDefault();
    }
  });

  return { open, close, refresh };
}
