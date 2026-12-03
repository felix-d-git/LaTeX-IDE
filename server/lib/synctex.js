// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const { execFile } = require('child_process');
const { childEnv } = require('./childEnv');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { isUtf8 } = require('buffer');

// pdfTeX/XeTeX on Windows store file names in the ANSI code page (cp1252), LuaTeX in
// UTF-8, and synctex prints the bytes as they are (#137) - decode each line on its own.
// ponytail: assumes cp1252 (western Windows); other code pages would need the system's.
const cp1252 = new TextDecoder('windows-1252');
function decodeOutput(buf) {
  return buf
    .toString('latin1')
    .split('\n')
    .map((l) => {
      const b = Buffer.from(l, 'latin1');
      return isUtf8(b) ? b.toString('utf8') : cp1252.decode(b);
    })
    .join('\n');
}

// Parses the "Key:value" line blocks the synctex CLI prints between
// "SyncTeX result begin"/"end". Several matches can appear for one query
// (one per text run on the source line); keep only the first block's
// fields since that's the point closest to the query.
function parseBlocks(output) {
  const result = {};
  // synctex.exe on Windows emits \r\n; JS regex `.` doesn't match \r, so a
  // trailing \r would stop `$` from ever matching - normalize line endings first.
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z]+):(.*)$/);
    if (m && !(m[1] in result)) result[m[1]] = m[2].trim();
  }
  return result;
}

// #137: synctex.exe gets its arguments in the ANSI code page. So the PDF is passed as a bare
// file name with the PDF's folder as cwd (cwd is wide-char, never mangled). A non-ASCII PDF
// name is staged as x.pdf (+ .synctex.gz) in a temp folder.
// Known limit: a non-ASCII *input* name (forward) is still ANSI-converted; LuaTeX (UTF-8)
// input names with non-ASCII characters are not found on Windows.
function stagePdf(pdfAbs) {
  const name = path.basename(pdfAbs);
  if (/^[\x20-\x7e]+$/.test(name)) return { cwd: path.dirname(pdfAbs), name, done() {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-stx-'));
  const stem = pdfAbs.replace(/\.pdf$/i, '');
  fs.copyFileSync(pdfAbs, path.join(tmp, 'x.pdf'));
  for (const ext of ['.synctex.gz', '.synctex']) {
    if (fs.existsSync(stem + ext)) fs.copyFileSync(stem + ext, path.join(tmp, 'x' + ext));
  }
  return { cwd: tmp, name: 'x.pdf', done() { fs.rmSync(tmp, { recursive: true, force: true }); } };
}
// #183: no absolute server paths (execFile errors contain the command line) to the client.
function fail(reject, err) {
  console.error('synctex:', err && err.message);
  reject(new Error('SyncTeX-Abfrage fehlgeschlagen.'));
}
// #184: strict numeric args (a ':' or '-' in them would shift synctex's field split / options).
const posInt = (v, max) => /^\d{1,9}$/.test(String(v)) && Number(v) >= 1 && Number(v) <= max;
const nonNeg = (v) => /^\d+(\.\d+)?$/.test(String(v)) && Number.isFinite(Number(v)) && Number(v) <= 1e7;
const bad = () => Object.assign(new Error('Ungültige Parameter.'), { badInput: true });
function checkForward(line) {
  if (!posInt(line, 1e7)) throw bad();
}
function checkInverse(page, x, y) {
  if (!posInt(page, 1e6) || !nonNeg(x) || !nonNeg(y)) throw bad();
}

function forward(pdfAbs, texAbs, line) {
  return new Promise((resolve, reject) => {
    try { checkForward(line); } catch (e) { return reject(e); }
    let st;
    try { st = stagePdf(pdfAbs); } catch (e) { return fail(reject, e); }
    execFile(
      'synctex',
      ['view', '-i', `${line}:0:${texAbs}`, '-o', st.name],
      { cwd: st.cwd, env: childEnv(), encoding: 'buffer' },
      (err, out) => {
        st.done();
        if (err) return fail(reject, err);
        const stdout = decodeOutput(out);
        const parsed = parseBlocks(stdout);
        if (!parsed.Page) return reject(new Error('Keine passende PDF-Position gefunden.'));
        const page = Number(parsed.Page);
        // Alle Treffer-Boxen der ersten Seite (je Textlauf eine), damit der
        // Client den ganzen Absatz hinterlegen kann.
        const boxes = stdout
          .split(/Output:/)
          .slice(1)
          .map(parseBlocks)
          .filter((b) => Number(b.Page) === page)
          .map((b) => ({ h: Number(b.h), v: Number(b.v), W: Number(b.W), H: Number(b.H) }));
        // synctex meldet dieselbe Box teils mehrfach (z. B. pro Eingabe-Tag).
        const unique = [...new Map(boxes.map((b) => [JSON.stringify(b), b])).values()];
        resolve({ page, h: Number(parsed.h), v: Number(parsed.v), boxes: unique });
      }
    );
  });
}

function inverse(pdfAbs, page, x, y) {
  return new Promise((resolve, reject) => {
    try { checkInverse(page, x, y); } catch (e) { return reject(e); }
    let st;
    try { st = stagePdf(pdfAbs); } catch (e) { return fail(reject, e); }
    execFile(
      'synctex',
      ['edit', '-o', `${page}:${x}:${y}:${st.name}`],
      { cwd: st.cwd, env: childEnv(), encoding: 'buffer' },
      (err, out) => {
        st.done();
        if (err) return fail(reject, err);
        const stdout = decodeOutput(out);
        // Alle Treffer (je Block einer), der erste liegt am nächsten am Klick.
        const hits = stdout
          .split(/Output:/)
          .slice(1)
          .map(parseBlocks)
          .filter((b) => b.Input && b.Line)
          .map((b) => ({ input: b.Input, line: Math.max(1, Number(b.Line) || 1) }));
        if (!hits.length) return reject(new Error('Keine passende Code-Stelle gefunden.'));
        resolve({ inputAbs: hits[0].input, line: hits[0].line, hits });
      }
    );
  });
}

function isFileInside(root, rel) {
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  try {
    return fs.statSync(path.join(root, rel)).isFile();
  } catch {
    return false;
  }
}

// SyncTeX-Eingabepfad -> Projektpfad ("kap/eins.tex"), oder null, wenn er nicht im
// Projekt liegt (z. B. eine .cls aus TeX Live). pdfTeX schreibt "<cwd>/./<Datei>",
// wobei <cwd> der echte Pfad ist (Symlink/Junction aufgelöst, unter Windows ggf. andere
// Schreibweise/Kodierung) - deshalb zuerst den Teil nach "/./" nehmen, dann relativ
// zum Projekt bzw. zu seinem echten Pfad.
function toProjectPath(root, input) {
  const norm = String(input).replace(/\\/g, '/');
  const candidates = [];
  const dot = norm.indexOf('/./');
  if (dot >= 0) candidates.push(path.normalize(norm.slice(dot + 3)));
  let real = root;
  try {
    real = fs.realpathSync(root);
  } catch {}
  for (const base of new Set([root, real])) {
    candidates.push(path.relative(base, path.resolve(base, norm)));
  }
  for (const rel of candidates) {
    if (isFileInside(root, rel)) return rel.split(path.sep).join('/');
  }
  return null;
}

// Erster Treffer, der im Projekt liegt.
function inverseInProject(root, pdfAbs, page, x, y) {
  return inverse(pdfAbs, page, x, y).then(({ hits }) => {
    for (const h of hits) {
      const file = toProjectPath(root, h.input);
      if (file) return { file, line: h.line };
    }
    throw new Error('Die Stelle gehört zu keiner Projektdatei.');
  });
}

module.exports = { checkForward, checkInverse, forward, inverse, inverseInProject, toProjectPath, decodeOutput };
