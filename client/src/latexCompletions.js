// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { snippetCompletion } from '@codemirror/autocomplete';
import { api } from './api.js';
import { verbatimRanges } from './latexLint.js';
import { t } from './i18n.js';

// Data part: one entry per LaTeX command/environment. Kept separate from the
// source function below so the list can be extended without touching the
// matching logic. `from`/`to` of a completion always cover the full typed
// range INCLUDING the leading backslash (see latexCompletionSource), so every
// `label` and every snippet template here also carries its own backslash -
// otherwise Tab would insert the backslash a second time.

function cmd(name, detail, snippet, { type = 'function', boost = 0 } = {}) {
  // Rechts grau der Typ (cmd/env); die Beschreibung steht im Info-Feld.
  return snippetCompletion(snippet, { label: `\\${name}`, type, detail: 'cmd', info: detail, boost });
}

function env(name, detail, body = '\t${0}', { boost = 0 } = {}) {
  return snippetCompletion(`\\begin{\${1:${name}}}\n${body}\n\\end{\${1:${name}}}`, {
    label: `\\begin{${name}}`,
    type: 'class',
    detail: 'env',
    info: detail,
    boost,
  });
}

function symbol(name, detail) {
  return { label: `\\${name}`, type: 'constant', detail: 'cmd', info: detail };
}

const GREEK_LETTERS = [
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta',
  'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi', 'rho',
  'sigma', 'tau', 'upsilon', 'phi', 'chi', 'psi', 'omega',
].map((name) => symbol(name, t`griechischer Buchstabe (${name})`));

const COMMANDS = [
  // Reihenfolge: \usepackage{}, \begin{}, \end{} ganz oben.
  cmd('usepackage', t('Paket laden'), '\\usepackage{${1:paket}}', { boost: 10 }),
  cmd('begin', t('Umgebung beginnen'), '\\begin{${1}}', { boost: 9 }),
  cmd('end', t('Umgebung beenden'), '\\end{${1}}', { boost: 8 }),

  // Gliederung
  cmd('section', t('Abschnitt'), '\\section{${1:Titel}}', { boost: 2 }),
  cmd('subsection', t('Unterabschnitt'), '\\subsection{${1:Titel}}'),
  cmd('subsubsection', t('Unterunterabschnitt'), '\\subsubsection{${1:Titel}}'),
  cmd('chapter', t('Kapitel'), '\\chapter{${1:Titel}}'),
  cmd('paragraph', t('Paragraph'), '\\paragraph{${1:Titel}}'),

  // Referenzen
  cmd('label', t('Label setzen'), '\\label{${1:key}}', { boost: 3 }),
  cmd('ref', t('Referenz einfügen'), '\\ref{${1:key}}', { boost: 3 }),
  cmd('pageref', t('Seitenreferenz einfügen'), '\\pageref{${1:key}}'),
  cmd('cite', t('Literaturzitat einfügen'), '\\cite{${1:key}}'),
  cmd('footnote', t('Fußnote einfügen'), '\\footnote{${1:Text}}'),

  // Textformatierung
  cmd('textbf', t('Fett formatieren'), '\\textbf{${1:Text}}', { boost: 3 }),
  cmd('textit', t('Kursiv formatieren'), '\\textit{${1:Text}}'),
  cmd('underline', t('Unterstreichen'), '\\underline{${1:Text}}'),
  cmd('emph', t('Hervorheben'), '\\emph{${1:Text}}'),
  cmd('texttt', t('Nichtproportionalschrift'), '\\texttt{${1:Text}}'),

  // Listen
  cmd('item', t('Listeneintrag'), '\\item ${0}', { type: 'keyword', boost: 3 }),
  env('itemize', t('Ungeordnete Liste'), '\t\\item ${0}'),
  env('enumerate', t('Geordnete Liste'), '\t\\item ${0}'),
  env('description', t('Beschreibungsliste'), '\t\\item[${2:Begriff}] ${0}'),

  // Mathe
  cmd('frac', t('Bruch'), '\\frac{${1:Zähler}}{${2:Nenner}}'),
  cmd('sqrt', t('Wurzel'), '\\sqrt{${1:x}}'),
  cmd('sum', t('Summenzeichen'), '\\sum_{${1:i=1}}^{${2:n}} ${0}'),
  cmd('int', t('Integralzeichen'), '\\int_{${1:a}}^{${2:b}} ${0}'),
  ...GREEK_LETTERS,
  env('equation', t('Nummerierte Gleichung'), '\t${1:a} = ${2:b}'),
  env('align', t('Mehrzeilige, ausgerichtete Gleichungen'), '\t${1:a} &= ${2:b}'),

  // Gleitobjekte
  env('figure', t('Abbildung (Gleitobjekt)'), '\t\\centering\n\t\\includegraphics[width=${2:0.8\\textwidth}]{${3:pfad}}\n\t\\caption{${4:Beschriftung}}\n\t\\label{fig:${5:label}}'),
  env('table', t('Tabelle (Gleitobjekt)'), '\t\\centering\n\t${0}\n\t\\caption{${2:Beschriftung}}\n\t\\label{tab:${3:label}}'),
  cmd('includegraphics', t('Bild einfügen'), '\\includegraphics[width=${1:0.8\\textwidth}]{${2:pfad}}', { boost: 1 }),
  cmd('caption', t('Beschriftung setzen'), '\\caption{${1:Text}}'),

  // Sonstiges
  cmd('newcommand', t('Neuen Befehl definieren'), '\\newcommand{\\${1:name}}{${2:Definition}}'),
  cmd('documentclass', t('Dokumentklasse festlegen'), '\\documentclass{${1:article}}'),
  cmd('input', t('Datei einbinden (input)'), '\\input{${1:datei}}'),
  cmd('include', t('Datei einbinden (include)'), '\\include{${1:datei}}'),
  env('document', t('Dokument-Umgebung'), '\t${0}'),
  env('center', t('Zentrierter Inhalt'), '\t${0}'),
];

// Umgebungsnamen für das Popup direkt nach "\begin{".
const ENV_NAMES = [...new Set([
  ...COMMANDS.filter((c) => c.label.startsWith('\\begin{')).map((c) => c.label.slice(7, -1)),
  'abstract', 'tabular', 'minipage', 'verbatim', 'quote', 'array', 'gather', 'multline',
  'align*', 'equation*', 'theorem', 'proof', 'lstlisting', 'thebibliography', 'titlepage',
])];

// Labels/Bib-Keys kurz cachen, damit nicht jeder Tastendruck den Server fragt.
let refsCache = null;
let refsAt = 0;
export async function getRefs() {
  if (!refsCache || Date.now() - refsAt > 5000) {
    refsCache = await api.refs().catch(() => ({ labels: [], bibKeys: [] }));
    refsAt = Date.now();
  }
  return refsCache;
}

export const REFERENCES_KEY = 'latex-ide-references-v1';
export function referencePrefs() {
  let p = {};
  try {
    p = JSON.parse(localStorage.getItem(REFERENCES_KEY)) || {};
  } catch {}
  return { search: 'advanced', format: 'bibtex', bibFiles: [], ...p };
}

const REF_RE =/\\(ref|eqref|pageref|autoref|cref|Cref|nameref|vref)\{[^}]*/;
const CITE_RE = /\\(cite|citep|citet|parencite|textcite|autocite|footcite|nocite)(\[[^\]]*\])*\{[^}]*/;

// \label im offenen Dokument (noch nicht gespeicherte zählen mit), ohne Kommentare, \verb und verbatim.
export function docLabels(text) {
  const verbatim = verbatimRanges(text);
  return [...text.matchAll(/\\\\|\\%|%[^\n]*|\\verb\*?([^a-zA-Z*\s])[^\n]*?\1|\\label\{([^{}]+)\}/g)]
    .filter((m) => m[2] && !verbatim.some(([a, b]) => m.index >= a && m.index < b))
    .map((m) => m[2]);
}

// Die von closeBrackets eingefügte "}" erst beim Übernehmen mitersetzen, sonst
// entsteht "}}". Nicht über result.to: CodeMirror filtert nach from..to, mit "}"
// darin passt keine Option mehr.
const closeTo = (state, to) => (state.sliceDoc(to, to + 1) === '}' ? to + 1 : to);
const eatBrace = (c) => {
  const apply = c.apply;
  return {
    ...c,
    apply: (view, completion, from, to) =>
      typeof apply === 'function'
        ? apply(view, completion, from, closeTo(view.state, to))
        : view.dispatch({
            changes: { from, to: closeTo(view.state, to), insert: apply },
            selection: { anchor: from + apply.length },
            userEvent: 'input.complete',
          }),
  };
};

async function argumentSource(context) {
  const env = context.matchBefore(/\\(begin|end)\{[a-zA-Z*]*/);
  if (env) {
    const isBegin = env.text.startsWith('\\begin');
    return {
      from: env.from + env.text.indexOf('{') + 1,
      to: env.to,
      options: ENV_NAMES.map((name) =>
        eatBrace(
          isBegin
            ? snippetCompletion(`${name}}\n\t\${0}\n\\end{${name}}`, { label: name, type: 'class', detail: 'env' })
            : { label: name, apply: `${name}}`, type: 'class', detail: 'env' }
        )
      ),
      validFor: /^[a-zA-Z*]*$/,
    };
  }
  const ref = context.matchBefore(REF_RE);
  const cite = !ref && context.matchBefore(CITE_RE);
  const m = ref || cite;
  if (!m) return null;
  // Bei \cite{a,b nur den letzten Key ersetzen.
  let from = m.from + Math.max(m.text.lastIndexOf('{'), m.text.lastIndexOf(',')) + 1;
  while (from < m.to && /\s/.test(context.state.sliceDoc(from, from + 1))) from++; // \cite{a, b}
  const { labels, bibKeys } = await getRefs();
  if (ref) return { from, to: m.to, options: [...new Set([...docLabels(context.state.doc.toString()), ...labels])].sort().map((l) => ({ label: l, type: 'variable', detail: 'label' })), validFor: /^[^},]*$/ };
  // Einstellungen ▸ Literatur: nur gewählte .bib-Dateien; "erweitert" sucht auch in Titel/Autor.
  const prefs = referencePrefs();
  // Auswahl gilt global: nur Dateien zählen, die es in diesem Projekt gibt (sonst leer -> alle)
  const chosen = prefs.bibFiles.filter((f) => bibKeys.some((b) => b.file === f));
  const keys = bibKeys.filter((b) => !chosen.length || chosen.includes(b.file));
  const option = (b) => ({ label: b.key, type: 'variable', detail: (b.author || 'bib').split(/\s+and\s+/)[0], info: b.title || undefined });
  if (prefs.search !== 'advanced') return { from, to: m.to, options: keys.map(option), validFor: /^[^},]*$/ };
  const q = context.state.sliceDoc(from, m.to).toLowerCase();
  const hits = keys.filter((b) => `${b.key} ${b.title} ${b.author}`.toLowerCase().includes(q));
  return { from, to: m.to, options: hits.map(option), filter: false };
}

export function latexCompletionSource(context) {
  if (context.matchBefore(/\{[^}\\]*/)) return argumentSource(context);
  const match = context.matchBefore(/\\[a-zA-Z]*/);
  if (!match) return null;
  return {
    from: match.from,
    to: match.to,
    options: COMMANDS,
    validFor: /^\\[a-zA-Z]*$/,
  };
}
