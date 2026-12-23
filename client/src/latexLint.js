// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Live-Syntaxprüfung beim Tippen (ohne Kompilieren): Klammern {} und \begin/\end.
// ponytail: zeichenweiser Scan, kennt nur Kommentare, \verb und verbatim-artige Umgebungen;
// \iffalse-Blöcke, catcode-Tricks oder Makros mit unbalancierten Argumenten melden ggf. falsch.
import { t } from './i18n.js';

const VERBATIM = /^(verbatim\*?|Verbatim\*?|lstlisting|minted|comment|filecontents\*?)$/;

// [von, bis] der verbatim-artigen Umgebungen samt \begin/\end (Gliederung, LanguageTool; #276).
// Kommentare und \verb beginnen keine Umgebung; ohne \end reicht sie bis zum Textende.
const VERBATIM_BLOCK = /\\\\|\\%|%[^\n]*|\\verb\*?([^a-zA-Z*\s])[^\n]*?\1|\\begin\{(verbatim\*?|Verbatim\*?|lstlisting|minted|comment|filecontents\*?)\}(?:[\s\S]*?\\end\{\2\}|[\s\S]*)/g;
export const verbatimRanges = (text) => [...text.matchAll(VERBATIM_BLOCK)].filter((m) => m[2]).map((m) => [m.index, m.index + m[0].length]);

// Index der zu text[open] === '{' passenden '}' (verschachtelt, \{ \} ausgenommen) oder -1.
function matchingBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

// Verbatim-artige Argumente (%, { } duerfen darin vorkommen): \url{..}, 1. Argument von \href, \lstinline/\mintinline.
// Gibt den Index des letzten uebersprungenen Zeichens zurueck oder -1 (nicht zutreffend).
function skipVerbatimArg(text, i) {
  const m = /^\\(url|href|lstinline|mintinline)\*?\s*(\[[^\]\n]*\])?\s*/.exec(text.slice(i, i + 200));
  if (!m) return -1;
  let p = i + m[0].length;
  if (m[1] === 'mintinline') {
    const lang = /^\{[^}\n]*\}\s*/.exec(text.slice(p, p + 80));
    if (!lang) return -1;
    p += lang[0].length;
  }
  const d = text[p];
  if (d === undefined || /[a-zA-Z\s]/.test(d)) return -1;
  if (d === '{') return matchingBrace(text, p);
  if (m[1] === 'url' || m[1] === 'href') return -1;
  const close = text.indexOf(d, p + 1);
  return close === -1 ? p : close;
}

export function latexSyntaxDiagnostics(text) {
  const out = [];
  const braces = []; // Positionen offener {
  const envs = []; // { name, from, to }
  const err = (from, to, message) => out.push({ from, to, severity: 'error', message, source: 'Syntax' });
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text[i];
    if (c === '%') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '\\') {
      const m = /^\\(begin|end)\s*\{([^}\n]*)\}/.exec(text.slice(i, i + 80));
      if (m) {
        const [whole, kind, name] = m;
        const to = i + whole.length;
        if (kind === 'begin') {
          if (VERBATIM.test(name)) {
            const end = text.indexOf(`\\end{${name}}`, to);
            if (end === -1) err(i, to, t`\\begin{${name}} ohne \\end{${name}}`);
            i = end === -1 ? n : end + `\\end{${name}}`.length - 1;
            continue;
          }
          envs.push({ name, from: i, to });
        } else {
          const top = envs[envs.length - 1];
          if (!top) err(i, to, t`\\end{${name}} ohne passendes \\begin`);
          else if (top.name !== name) {
            err(i, to, t`\\end{${name}} schließt \\begin{${top.name}}`);
            if (envs.some((e) => e.name === name)) while (envs.length && envs.pop().name !== name);
          } else envs.pop();
        }
        i = to - 1;
      } else if (/^\\(url|href|lstinline|mintinline)\b/.test(text.slice(i, i + 12)) && skipVerbatimArg(text, i) >= 0) {
        i = skipVerbatimArg(text, i);
      } else if (text.startsWith('\\verb', i) && /[^a-zA-Z]/.test(text[i + 5] || '')) {
        const d = text[i + 5] === '*' ? i + 6 : i + 5; // \verb*|…|
        const close = text.indexOf(text[d], d + 1);
        i = close === -1 ? d : close;
      } else i++; // \{ \} \% usw. überspringen
    } else if (c === '{') braces.push(i);
    else if (c === '}') {
      if (braces.length) braces.pop();
      else err(i, i + 1, t('`}` ohne öffnende `{`'));
    }
  }
  for (const p of braces) err(p, p + 1, t('`{` wird nicht geschlossen'));
  for (const e of envs) err(e.from, e.to, t`\\begin{${e.name}} ohne \\end{${e.name}}`);
  return out;
}

// Selbsttest (package.json ist CommonJS): mit esbuild als .mjs bündeln und mit node starten (Deutsch)
// npx esbuild client/src/latexLint.js --bundle --format=esm --outfile=<tmp>/latexLint.mjs
if (typeof process !== 'undefined' && /latexLint\.mjs$/.test(process.argv?.[1] || '')) {
  const msgs = (src) => latexSyntaxDiagnostics(src).map((d) => d.message);
  const assert = (ok, what) => { if (!ok) { console.error('FAIL', what); process.exit(1); } };
  assert(msgs('\\begin{a}\\textbf{x}\\end{a} % {').length === 0, 'sauber');
  assert(msgs('\\section{x').join() === '`{` wird nicht geschlossen', 'offene {');
  assert(msgs('x}').join() === '`}` ohne öffnende `{`', 'extra }');
  assert(msgs('\\begin{itemize}\n\\item a').join() === '\\begin{itemize} ohne \\end{itemize}', 'kein end');
  assert(msgs('\\begin{a}\\begin{b}\\end{a}').length === 1, 'falsch verschachtelt');
  assert(msgs('\\begin{verbatim}{ \\begin{x}\\end{verbatim}\\verb|}| \\verb*|{| \\{').length === 0, 'verbatim');
  console.log('latexLint OK');
}
