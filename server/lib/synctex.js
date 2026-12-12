// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const { execFile } = require('child_process');
const { childEnv } = require('./childEnv');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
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
// (Forward with a non-ASCII input name reads the .synctex itself, see below.)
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

// #137: forward search in JS - synctex.exe gets its arguments as ANSI, but the .synctex.gz holds
// UTF-8 (LuaTeX) or cp1252 (pdfTeX/XeTeX on Windows) names, so umlauts never matched.
const normPath = (p) => {
  const n = path.posix.normalize(p.normalize('NFC').replace(/\\/g, '/'));
  return process.platform === 'win32' ? n.toLowerCase() : n;
};
// Input path of the .synctex (absolute, "<cwd>/./x.tex" or relative) is this file?
function sameFile(input, texAbs) {
  const tex = normPath(texAbs);
  const dot = input.replace(/\\/g, '/').lastIndexOf('/./');
  const tail = dot >= 0 ? input.slice(dot + 3) : /^([a-z]:)?[\\/]/i.test(input) ? null : input;
  if (tail !== null) return tex.endsWith('/' + normPath(tail).replace(/^\.\//, ''));
  return normPath(input) === tex;
}

// Outermost hbox of the chain of hboxes around the current record (synctex reports that one).
function outerHbox(stack) {
  let i = stack.length - 1;
  while (i > 0 && stack[i - 1] && stack[i - 1].c === '(') i--;
  const b = stack[i], vb = stack[i - 1];
  // Nearly full-width boxes (list items) report h and width of the enclosing vbox, like synctex.
  // ponytail: empirical 0.5 threshold; narrow boxes (display math) keep their own extent.
  return b && (b.vis ||= vb && b.W * 2 >= vb.W ? { ...b, x: vb.x, W: vb.W } : b);
}
// Boxes (PDF points, like `synctex view`: v = baseline + depth, H = height + depth) of the records
// of texAbs on `line`. Mirrors synctex's behavior; blank lines and \input/\end lines can still
// pick a different neighbour box than synctex.
function parseForward(buf, texAbs, line) {
  const lines = buf.toString('latin1').split(/\r?\n/);
  const tags = new Set();
  let mag = 1, unit = 1, xo = 0, yo = 0, page = 0;
  const found = [];
  const stack = [];
  const num = (s) => Number(s);
  for (const l of lines) {
    const c = l[0];
    let m;
    if (c === 'I' && (m = /^Input:(\d+):(.*)$/.exec(l))) {
      if (sameFile(decodeOutput(Buffer.from(m[2], 'latin1')), texAbs)) tags.add(m[1]);
    } else if (c === '{') page = num(l.slice(1));
    else if (c === '(' || c === '[') {
      m = /^.(\d+),(\d+):(-?\d+),(-?\d+):(-?\d+),(-?\d+),(-?\d+)/.exec(l);
      stack.push(m ? { c, x: num(m[3]), y: num(m[4]), W: num(m[5]), H: num(m[6]), D: num(m[7]) } : null);
    } else if (c === ')' || c === ']') stack.pop();
    else if (c === 'h' || c === 'x' || c === 'k' || c === 'g' || c === '$') {
      m = /^.(\d+),(\d+):(-?\d+),(-?\d+)(?::(-?\d+),(-?\d+),(-?\d+))?/.exec(l);
      if (!m || !tags.has(m[1])) continue;
      const isBox = c === 'h' && m[5] !== undefined;
      const box = isBox
        ? { x: num(m[3]), y: num(m[4]), W: num(m[5]), H: num(m[6]), D: num(m[7]) }
        : outerHbox(stack);
      if (box) found.push({ line: num(m[2]), page, box, isBox });
    } else if (c === 'M' && (m = /^Magnification:(.*)$/.exec(l))) mag = num(m[1]) || 1;
    else if (c === 'U' && (m = /^Unit:(.*)$/.exec(l))) unit = num(m[1]) || 1;
    else if (c === 'X' && (m = /^X Offset:(.*)$/.exec(l))) xo = num(m[1]) || 0;
    else if (c === 'Y' && (m = /^Y Offset:(.*)$/.exec(l))) yo = num(m[1]) || 0;
  }
  const pt = (sp, off) => ((sp * unit * mag) / 1000 + off) / 65536 * (72 / 72.27);
  // Like synctex: try the line, then line+1, line-1, line+2, ... ; leaves first, void boxes only
  // if a line has no leaf; the parent boxes with the most matching leaves come first.
  const maxLine = Math.max(0, ...found.map((f) => f.line));
  for (let k = 0; k <= maxLine + line; k++) {
    for (const l of k ? [line + k, line - k] : [line]) {
      for (const leavesOnly of [true, false]) {
        const hits = found.filter((f) => f.line === l && !(leavesOnly && f.isBox));
        if (!hits.length) continue;
        const weight = new Map();
        for (const f of hits) weight.set(f.box, (weight.get(f.box) || 0) + 1);
        const boxes = new Map(hits.map((f) => [f.box, f.page]));
        return [...boxes]
          .sort((a, b) => weight.get(b[0]) - weight.get(a[0]))
          .map(([b, p]) => ({ page: p, h: pt(b.x, xo), v: pt(b.y + b.D, yo), W: pt(b.W, 0), H: pt(b.H + b.D, 0) }));
      }
    }
  }
  return [];
}

// ASCII path: synctex.exe is exact. Non-ASCII path (ANSI argument problem) or no hit: own parser.
async function forward(pdfAbs, texAbs, line) {
  checkForward(line);
  if (/^[\x20-\x7e]+$/.test(texAbs)) {
    try { return await forwardExe(pdfAbs, texAbs, line); } catch (e) { if (e.badInput) throw e; }
  }
  return forwardJs(pdfAbs, texAbs, line);
}

function forwardExe(pdfAbs, texAbs, line) {
  return new Promise((resolve, reject) => {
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

function forwardJs(pdfAbs, texAbs, line) {
  const stem = pdfAbs.replace(/\.pdf$/i, '');
  let buf;
  try {
    buf = fs.existsSync(stem + '.synctex.gz') ? zlib.gunzipSync(fs.readFileSync(stem + '.synctex.gz')) : fs.readFileSync(stem + '.synctex');
  } catch (e) {
    return Promise.reject(new Error('Keine passende PDF-Position gefunden.'));
  }
  const hits = parseForward(buf, texAbs, Number(line));
  if (!hits.length) throw new Error('Keine passende PDF-Position gefunden.');
  const { page, h, v } = hits[0];
  // Alle Treffer-Boxen der ersten Seite (je Textlauf eine), damit der Client den ganzen Absatz hinterlegen kann.
  const boxes = hits.filter((b) => b.page === page).map(({ h, v, W, H }) => ({ h, v, W, H }));
  const unique = [...new Map(boxes.map((b) => [JSON.stringify(b), b])).values()];
  return { page, h, v, boxes: unique };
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
    const out = rel.split(path.sep).join('/');
    // Erzeugte Dateien (.bbl/.ind/.gls im Ausgabeordner, minted-Cache) sind kein Sprungziel
    if (/^(\.latex-ide-out|_minted[^/]*)\//.test(out)) continue;
    if (isFileInside(root, rel)) return out;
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
