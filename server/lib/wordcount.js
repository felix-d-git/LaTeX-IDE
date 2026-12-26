// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const fs = require('fs');
const path = require('path');
const { safeResolve } = require('./fsTree');

function stripComments(text) {
  // Gerade Anzahl Backslashes vor % (\\%) = Zeilenumbruch + Kommentar; \% bleibt literal.
  return text.replace(/(^|[^\\])((?:\\\\)*)%.*$/gm, '$1$2');
}

// Follows \input{...}/\include{...} so chapter files split out of main.tex (the common
// thesis layout) get counted too - not a full TeX expansion, just a few levels.
// Runs synchronously on the main thread, so cycles are skipped and the total is capped (#252).
// ponytail: fixed caps, far above any real thesis; make them limits if one ever hits them.
const MAX_INCLUDES = 500;
const MAX_CHARS = 5_000_000;

function expandInputs(root, text, mainRelPath, read = (abs) => fs.readFileSync(abs, 'utf8')) {
  const active = new Set(mainRelPath ? [safeResolve(root, mainRelPath)] : []); // current include path
  let includes = 0;
  let chars = text.length;
  const expand = (part, depth) => (depth > 3 ? part : part.replace(/\\(?:input|include)\{([^}]+)\}/g, (match, file) => {
    let relPath = file.trim();
    if (!relPath.endsWith('.tex')) relPath += '.tex';
    try {
      // \input{../../other-user/x} must not read outside the project.
      const abs = safeResolve(root, relPath);
      if (active.has(abs) || includes >= MAX_INCLUDES || chars >= MAX_CHARS || !fs.existsSync(abs)) return '';
      includes += 1;
      const content = stripComments(read(abs));
      chars += content.length;
      if (chars > MAX_CHARS) return '';
      active.add(abs);
      const out = expand(content, depth + 1);
      active.delete(abs);
      return out;
    } catch (e) {
      return '';
    }
  }));
  return expand(text, 0);
}

const HEADER_RE = /\\(?:chapter|section|subsection|subsubsection|paragraph)\*?\{/g;
const MATH_DISPLAY_RE =
  /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\begin\{(?:equation|align|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|gather|multline)\*?\}/g;
const MATH_INLINE_RE = /\$(?:[^$\\]|\\.)+\$|\\\((?:[^\\]|\\.)*?\\\)/g;

// Rough word count (LaTeX-aware but not a full
// parser): strips comments, expands one level of \input/\include, counts
// headers/math regions separately, then strips remaining commands/braces
// before counting words in what's left.
// texts: { path: text } of open files that are newer than the file on disk.
function countWords(root, mainRelPath, texts = {}) {
  const open = new Map(Object.entries(texts).map(([rel, text]) => [safeResolve(root, rel), String(text)]));
  const read = (abs) => open.get(abs) ?? fs.readFileSync(abs, 'utf8');
  const mainAbs = safeResolve(root, mainRelPath);
  let text = read(mainAbs);
  // Kommentare zuerst: auskommentierte \input-Zeilen dürfen nichts einbinden.
  text = expandInputs(root, stripComments(text), mainRelPath, read);

  const headers = (text.match(HEADER_RE) || []).length;
  const mathDisplay = (text.match(MATH_DISPLAY_RE) || []).length;
  const withoutDisplay = text.replace(MATH_DISPLAY_RE, ' ');
  const mathInline = (withoutDisplay.match(MATH_INLINE_RE) || []).length;

  let prose = withoutDisplay.replace(MATH_INLINE_RE, ' ');
  // Formatierungsbefehle behalten ihren Text (\emph{x}, \footnote{x}), alle anderen verlieren das Argument.
  // Überschriften und Bildunterschriften zählen mit, bei \textcolor nur der Text, nicht die Farbe (#259).
  prose = prose.replace(/\\(?:textcolor|colorbox)(?:\[[^\]]*\])?\{[^{}]*\}\{/g, ' {');
  prose = prose.replace(/\\(?:emph|textbf|textit|texttt|textsc|textsl|textrm|textsf|textup|underline|footnote|mbox|text|part|chapter|section|subsection|subsubsection|paragraph|subparagraph|caption)\*?(?:\[[^\]]*\])?\{/g, ' {');
  prose = prose.replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?(\{[^{}]*\})?/g, ' ');
  prose = prose.replace(/[{}\\]/g, ' ');
  const words = (prose.match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) || []).length;

  return { words, headers, mathInline, mathDisplay };
}

module.exports = { countWords, expandInputs, stripComments };
