// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// R4: „File outline" unter dem Dateibaum — Gliederung der aktiven .tex-Datei
// aus den Sectioning-Befehlen, 28px-Zeilen, 24px Einzug je Ebene, genau eine
// Zeile trägt die Hervorhebung (die Sektion an der Cursorposition).

import { verbatimRanges } from './latexLint.js';
import { t } from './i18n.js';

const LEVELS = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph'];
const SECTION_RE = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*/;

export function parseOutline(doc) {
  const items = [];
  const text = doc.toString();
  let masked = '';
  let pos = 0;
  for (const [a, b] of verbatimRanges(text)) {
    masked += text.slice(pos, a) + text.slice(a, b).replace(/[^\n]/g, ' ');
    pos = b;
  }
  const lines = (masked + text.slice(pos)).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = SECTION_RE.exec(lines[i]);
    if (!m) continue;
    let at = m[0].length;
    if (lines[i][at] === '[') at = skipOptional(lines[i], at);
    while (/\s/.test(lines[i][at] || '')) at++;
    if (lines[i][at] !== '{') continue;
    const title = extractBraces(lines[i], at);
    items.push({ level: LEVELS.indexOf(m[1]), title: title || m[1], line: i + 1 });
  }
  return items;
}

// Index hinter dem [..]-Kurztitel; Klammern dürfen darin verschachtelt sein.
function skipOptional(text, i) {
  let square = 0;
  let curly = 0;
  for (; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '{') curly++;
    else if (text[i] === '}') curly--;
    else if (curly) continue;
    else if (text[i] === '[') square++;
    else if (text[i] === ']' && --square === 0) return i + 1;
  }
  return i;
}

// Anzeigetext: Logos ausschreiben, \{ \} als Zeichen behalten, übrige Befehle weg.
function cleanTitle(title) {
  return title
    .replace(/\\(LaTeX|TeX|BibTeX)(?![a-zA-Z])(\{\})?/g, '$1')
    .replace(/\\([{}])/g, (_, c) => (c === '{' ? '\x01' : '\x02'))
    .replace(/\\([%&_#$ ])/g, '$1')
    .replace(/\\[a-zA-Z]+\s*/g, '')
    .replace(/[{}]/g, '')
    .replace(/\x01/g, '{')
    .replace(/\x02/g, '}')
    .trim();
}

// Titel bis zur passenden schließenden Klammer lesen (verschachtelte Makros
// wie \emph{...} im Titel würden ein simples /\{(.+?)\}/ zerlegen).
function extractBraces(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return cleanTitle(text.slice(openIdx + 1, i));
    }
  }
  return text.slice(openIdx + 1).trim();
}

export function setupOutline({ editorMgr, getActivePath }) {
  const body = document.getElementById('outline-body');
  const crumbsEl = document.getElementById('editor-breadcrumbs');
  let items = [];

  // Breadcrumbs: Ordner › Datei › übergeordnete Abschnitte › aktueller Abschnitt.
  function renderCrumbs(path, activeIdx) {
    const parts = path ? path.split('/') : [];
    if (activeIdx >= 0) {
      const chain = [];
      let level = Infinity;
      for (let i = activeIdx; i >= 0; i--) {
        if (items[i].level < level) {
          chain.unshift(items[i].title);
          level = items[i].level;
        }
      }
      parts.push(...chain);
    }
    crumbsEl.replaceChildren(
      ...parts.flatMap((p, i) => [
        ...(i ? [Object.assign(document.createElement('span'), { className: 'crumb-sep', textContent: '›' })] : []),
        Object.assign(document.createElement('span'), { textContent: p }),
      ])
    );
  }

  function currentLine() {
    const view = editorMgr.view;
    if (!view) return 1;
    return view.state.doc.lineAt(view.state.selection.main.head).number;
  }

  function showEmpty(text) {
    body.replaceChildren(Object.assign(document.createElement('div'), { className: 'outline-empty', textContent: text }));
  }

  function render() {
    const path = getActivePath && getActivePath();
    body.innerHTML = '';
    // path kann eine Vorschau sein; dann gehört der Editorinhalt nicht dazu
    if (!path || path !== editorMgr.getActivePath() || !/\.(tex|ltx|sty|cls)$/i.test(path)) {
      items = [];
      showEmpty(t('Keine .tex-Datei geöffnet.'));
      renderCrumbs(path, -1);
      return;
    }
    items = parseOutline(editorMgr.view.state.doc);
    if (items.length === 0) {
      showEmpty(t('Keine Gliederungsebenen gefunden.'));
      renderCrumbs(path, -1);
      return;
    }
    const minLevel = Math.min(...items.map((i) => i.level));
    const cur = currentLine();
    // Genau eine Zeile ist hervorgehoben: die letzte Sektion vor dem Cursor.
    let activeIdx = 0; // vor der ersten Sektion gilt die erste als aktuell
    for (let i = 0; i < items.length; i++) if (items[i].line <= cur) activeIdx = i;
    renderCrumbs(path, items[0].line <= cur ? activeIdx : -1);

    items.forEach((item, idx) => {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'outline-item-link' + (idx === activeIdx ? ' is-current' : '');
      link.style.paddingLeft = `${4 + (item.level - minLevel) * 24}px`;
      link.textContent = item.title;
      link.title = item.title;
      link.addEventListener('click', () => {
        editorMgr.jumpToLine(item.line);
        render();
      });
      body.appendChild(link);
    });
  }

  return { render };
}
