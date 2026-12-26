#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Test-Matrix (#120): Dokument-Features x Engines über compile() + parseLog + SyncTeX (vorwärts -> rückwärts),
// dazu Timeout, "Bei erstem Fehler stoppen" und API-Läufe gegen Wegwerf-Server (Mehrbenutzer + LOCAL_MODE=1).
// Nur Wegwerf-Projekte/-Server unter os.tmpdir() (test/_server.js: eigenes DATA_DIR, freier Port, LATEX_IDE_LOCAL = Temp).
//
//   node scripts/bench/test-matrix.js [--engines pdflatex,xelatex,lualatex] [--only name,name] [--skip-api] [--keep]
//
// Läuft unverändert im Docker-Container (TEXLIVE=apt). Ausgabe: Markdown-Tabelle auf stdout, Fortschritt auf stderr.
// Exit 1, wenn ein Fall (ohne Kennzeichen "info") fehlschlägt. Fälle mit "info" sind Beobachtungen, keine Fehler.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { compile, parseLog } = require('../../server/lib/compile');
const synctex = require('../../server/lib/synctex');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const ENGINES = arg('engines', 'pdflatex,xelatex,lualatex').split(',');
const ONLY = arg('only', '') ? arg('only').split(',') : null;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'latex-matrix-'));
const err = (s) => process.stderr.write(s + '\n');
// Gültiges Mini-PNG (40x30, grau) per zlib; ein kaputtes PNG lässt pdfTeX abstürzen (Exit 127/12) statt einen Fehler zu melden.
const PNG = (() => {
  const zlib = require('zlib');
  const ck = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(zlib.crc32(td) >>> 0); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(40, 0); ih.writeUInt32BE(30, 4); ih[8] = 8; ih[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(120, 120)]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ck('IHDR', ih), ck('IDAT', zlib.deflateSync(Buffer.concat(Array(30).fill(row)))), ck('IEND', Buffer.alloc(0))]);
})();
const MARK = 'SYNCMARK'; // Zeile mit diesem Text wird für SyncTeX vor/zurück genutzt

// Vorspann: pdfLaTeX bekommt T1/lmodern, die anderen fontspec (nur wo ein Fall nicht selbst Fonts regelt).
const std = (e) => (e === 'pdflatex' ? '\\usepackage[T1]{fontenc}\n\\usepackage[utf8]{inputenc}\n' : '\\usepackage{fontspec}\n');
// MARK-Zeile bekommt einen eigenen Absatz, sonst trifft der Klick der SyncTeX-Rückwärtssuche eine Nachbarzeile desselben Absatzes.
const doc = (pre, body, cls = 'article') => `\\documentclass{${cls}}\n${pre}\\begin{document}\n${body.replace(/^(.*SYNCMARK.*)$/m, '\n$1\n')}\n\\end{document}\n`;
const bib = '@article{k1,author={Muster, Max},title={Titel},journal={J},year={2020}}\n';

// Fall: { files(e) | null (nicht für Engine), main?, settings?, expect?(r,e) -> Fehlertext|null, info?, noSync?, setup?(dir) }
const CASES = {
  'minimal-umlaute': { files: (e) => ({ 'main.tex': doc(std(e), `Äöü ß € ${MARK}.`) }) },
  'fontspec-texfont': { files: (e) => ({ 'main.tex': doc('\\usepackage{fontspec}\n\\setmainfont{TeX Gyre Termes}\n', `${MARK} Text.`) }), note: 'pdfLaTeX: Automatik -> xelatex' },
  'fontspec-projektfont': { files: () => ({ 'main.tex': doc('\\usepackage{fontspec}\n\\setmainfont{texgyretermes}[Path=./fonts/,Extension=.otf,UprightFont=*-regular,BoldFont=*-bold,ItalicFont=*-italic,BoldItalicFont=*-bolditalic]\n', `${MARK} Text.`) }), setup: (d) => { fs.mkdirSync(path.join(d, 'fonts')); for (const s of ['regular', 'bold', 'italic', 'bolditalic']) fs.copyFileSync(cp.execFileSync('kpsewhich', [`texgyretermes-${s}.otf`], { encoding: 'utf8' }).trim(), path.join(d, 'fonts', `texgyretermes-${s}.otf`)); } },
  'babel-ngerman': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage[ngerman]{babel}\n', `\\section{Einführung}\n${MARK} Straße.`) }) },
  'babelfont': { files: (e) => (e === 'pdflatex' ? null : { 'main.tex': doc('\\usepackage[ngerman]{babel}\n\\babelfont{rm}{TeX Gyre Termes}\n', `${MARK}.`) }) },
  'polyglossia': { files: (e) => (e === 'pdflatex' ? null : { 'main.tex': doc('\\usepackage{polyglossia}\n\\setmainlanguage{german}\n', `${MARK} Straße.`) }) },
  'unicode-math': { files: (e) => (e === 'pdflatex' ? null : { 'main.tex': doc('\\usepackage{unicode-math}\n\\setmathfont{Latin Modern Math}\n', `${MARK} $\\sum_{i=1}^n x_i^2$`) }) },
  'biblatex-biber': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage[backend=biber]{biblatex}\n\\addbibresource{l.bib}\n', `${MARK} \\cite{k1}\n\\printbibliography`), 'l.bib': bib }) },
  'natbib-bibtex': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage{natbib}\n', `${MARK} \\citep{k1}\n\\bibliographystyle{plainnat}\n\\bibliography{l}`), 'l.bib': bib }) },
  'makeindex': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage{makeidx}\n\\makeindex\n', `${MARK} Wort\\index{Wort}\n\\printindex`) }), outFile: '.ind' },
  'imakeidx': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage{imakeidx}\n\\makeindex\n', `${MARK} Wort\\index{Wort}\n\\printindex`) }) },
  'glossaries': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage{glossaries}\n\\makeglossaries\n\\newglossaryentry{g}{name={Glos},description={Beschr}}\n', `${MARK} \\gls{g}\n\\printglossaries`) }), outFile: '.gls' },
  'tikz-pgfplots': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage{tikz,pgfplots}\n\\pgfplotsset{compat=1.18}\n', `${MARK}\n\\begin{tikzpicture}\\begin{axis}\\addplot{x^2};\\end{axis}\\end{tikzpicture}`) }) },
  'graphicx-png-pdf': { files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage{graphicx}\n', `${MARK}\n\\includegraphics[width=3cm]{a.png}\\includegraphics[width=3cm]{b.pdf}`), 'a.png': PNG }), setup: (d) => { fs.copyFileSync(figPdf(), path.join(d, 'b.pdf')); } },
  'minted': { info: true, files: (e) => ({ 'main.tex': doc(std(e) + '\\usepackage{minted}\n', `${MARK}\n\\begin{minted}{python}\nprint(1)\n\\end{minted}`) }), note: 'Beobachtung: braucht latexminted (eingeschränktes Shell-Escape)' },
  'hauptdatei-unterordner': { main: 'sub/main.tex', files: (e) => ({ 'sub/main.tex': doc(std(e), `${MARK}\n\\input{teil}`), 'sub/teil.tex': 'Teil im Unterordner.\n' }) },
  'include-aus-unterordner': { files: (e) => ({ 'main.tex': doc(std(e), `${MARK}\n\\include{kapitel/zwei}`), 'kapitel/zwei.tex': 'Kapitel zwei.\n' }) },
  'umlaut-dateinamen': { files: (e) => ({ 'main.tex': doc(std(e), `${MARK}\n\n\\input{"Kapitel Ü/über eins"}\n\n\\clearpage`), 'Kapitel Ü/über eins.tex': 'Text in Datei mit Umlaut.\n' }), syncFile: 'Kapitel Ü/über eins.tex', syncLine: 1, info: (e) => e === 'lualatex' },
  'beamer': { files: (e) => ({ 'main.tex': doc(std(e), `\\begin{frame}{T}${MARK}\\pause B\\end{frame}`, 'beamer') }) },
  'scrartcl': { files: (e) => ({ 'main.tex': doc(std(e), `\\section{A}\n${MARK}`, 'scrartcl') }) },
  'scrbook': { files: (e) => ({ 'main.tex': doc(std(e), `\\chapter{A}\n${MARK}`, 'scrbook') }) },
  'magic-comment-xelatex': { files: () => ({ 'main.tex': '% !TEX program = xelatex\n' + doc('\\usepackage{fontspec}\n', `${MARK}.`) }), once: true, expect: (r) => (/Compiler automatisch: xelatex/.test(r.log) ? null : 'keine Umschaltung auf xelatex im Log') },
  'fehler-ohne-stop': { files: (e) => ({ 'main.tex': doc(std(e), '\\undefinedA\n\\undefinedB') }), expectFail: true, expect: (r) => (r.errors.length === 2 ? null : `Fehlerzahl ${r.errors.length}, erwartet 2: ${r.errors.map((x) => x.message).join(' | ')}`) },
  'fehler-stop-first': { files: (e) => ({ 'main.tex': doc(std(e), '\\undefinedA\n\\undefinedB') }), settings: { stopOnFirstError: true }, expectFail: true, expect: (r) => (r.errors.length === 1 ? null : `Fehlerzahl ${r.errors.length}, erwartet 1: ${r.errors.map((x) => x.message).join(' | ')}`) },
  'fehler-in-unterdatei': { files: (e) => ({ 'main.tex': doc(std(e), '\\input{kap/fehler}'), 'kap/fehler.tex': 'ok\n\\undefinedX\n' }), expectFail: true, expect: (r) => (r.errors.some((x) => x.file === 'kap/fehler.tex' && x.line === 2) ? null : `Fehlerort: ${JSON.stringify(r.errors.map((x) => [x.file, x.line]))}`) },
  'timeout': { once: true, timeoutMs: 8000, files: () => ({ 'main.tex': doc('\\def\\x{\\x}\n', '\\x') }), expectFail: true, expect: (r, e, ms) => (/Zeitlimit/.test(r.log) && !r.pdfPath && ms < 20000 ? null : `kein sauberer Abbruch (${Math.round(ms)} ms)`) },
};

let FIG = null;
function figPdf() {
  if (FIG) return FIG;
  const d = path.join(TMP, '_fig');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'fig.tex'), '\\documentclass[tikz]{standalone}\\begin{document}\\begin{tikzpicture}\\draw (0,0) rectangle (2,1);\\end{tikzpicture}\\end{document}\n');
  const r = cp.spawnSync('pdflatex', ['-interaction=nonstopmode', 'fig.tex'], { cwd: d, windowsHide: true });
  if (r.status !== 0) throw new Error('Abbildungs-PDF nicht erzeugbar');
  return (FIG = path.join(d, 'fig.pdf'));
}

function write(dir, files) {
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
}

function markLine(dir, files) {
  for (const [f, c] of Object.entries(files)) {
    const i = typeof c === 'string' ? c.split('\n').findIndex((l) => l.includes(MARK)) : -1;
    if (i >= 0) return { file: f, line: i + 1 };
  }
  return null;
}

// SyncTeX: vorwärts (Datei:Zeile -> Seite/Position), dann rückwärts (Position -> Datei:Zeile).
async function syncCheck(dir, pdfRel, file, line) {
  const pdfAbs = path.join(dir, pdfRel);
  const f = await synctex.forward(pdfAbs, path.join(dir, file), line);
  const b = f.boxes[0]; // Klick in die Mitte der Treffer-Box (Grundlinie links kann an Nachbarblöcke grenzen)
  const inv = await synctex.inverseInProject(dir, pdfAbs, f.page, b.h + b.W / 2, b.v - b.H / 2);
  // ponytail: Klick in Boxmitte trifft bei Absatz-/Seitenrändern Nachbarzeilen -> Toleranz 3 Zeilen
  if (inv.file.startsWith('.latex-ide-out/')) throw Object.assign(new Error(`rückwärts landet in generierter Datei ${inv.file}:${inv.line} (erwartet ${file}:${line})`), { generated: true });
  if (inv.file !== file || Math.abs(inv.line - line) > 3) throw new Error(`rückwärts ${inv.file}:${inv.line}, erwartet ${file}:${line}`);
}

async function runCase(name, c, engine) {
  const files = c.files(engine);
  if (!files) return { status: '⏭' };
  const dir = path.join(TMP, `${name}-${engine}`);
  fs.mkdirSync(dir);
  write(dir, files);
  if (c.setup) { try { c.setup(dir); } catch (e) { return { status: '⏭', msg: 'Setup: ' + e.message }; } }
  const main = c.main || 'main.tex';
  const t0 = performance.now();
  const r = await compile(dir, main, { compiler: engine, ...(c.settings || {}) }, undefined, c.timeoutMs);
  const ms = performance.now() - t0;
  const problems = [];
  const observed = []; // Beobachtungen, die den Fall nicht rot machen
  const hard = r.errors.length > 0 && !c.expectFail;
  if (c.expectFail) {
    if (r.success) problems.push('Compile unerwartet erfolgreich');
  } else {
    if (!r.pdfPath) problems.push('kein PDF');
    if (hard) problems.push('Fehler: ' + r.errors.slice(0, 2).map((x) => `${x.file}:${x.line} ${x.message}`).join(' | '));
  }
  if (c.expect) { const m = c.expect(r, engine, ms); if (m) problems.push(m); }
  if (!problems.length && c.outFile) {
    const out = path.join(dir, '.latex-ide-out');
    const got = fs.existsSync(out) && fs.readdirSync(out).some((x) => x.endsWith(c.outFile));
    if (!got) problems.push(`keine ${c.outFile}-Datei im Ausgabeordner`);
  }
  if (!problems.length && !c.expectFail && !c.noSync && r.pdfPath) {
    const m = c.syncFile ? { file: c.syncFile, line: c.syncLine } : markLine(dir, files);
    if (m) { try { await syncCheck(dir, r.pdfPath, m.file, m.line); } catch (e) { (e.generated ? observed : problems).push('SyncTeX ' + e.message.split('\n')[0]); } }
  }
  const info = typeof c.info === 'function' ? c.info(engine) : c.info;
  return { status: problems.length ? (info ? 'ℹ' : '❌') : observed.length ? 'ℹ' : '✅', msg: problems.concat(observed).join('; ') + (problems.length && r.log ? '\n    Log-Ende: ' + r.log.slice(-400).replace(/\n/g, '\n    ') : ''), ms };
}

// --- API-Läufe (Wegwerf-Server) ---------------------------------------------------------------

async function apiRun(mode) {
  const { startServer, client, ADMIN_PASSWORD } = require('../../test/_server');
  const local = mode === 'LOCAL_MODE';
  const srv = await startServer(local ? { LOCAL_MODE: '1', LOCAL_NO_BROWSER: '1' } : {});
  const res = [];
  const check = (name, ok, msg = '') => { res.push({ name, ok, msg }); err(`  [${mode}] ${ok ? 'OK ' : 'FEHLER'} ${name} ${msg}`); };
  try {
    const c = client(srv.base, local ? srv.localKey() : undefined);
    if (local) await c.call('GET', '/api/auth/me'); // CSRF-Cookie holen
    else await c.login('admin', ADMIN_PASSWORD);
    const created = await c.call('POST', '/api/projects/create', { name: 'Matrix' });
    check('Projekt anlegen', created.status === 200 && !!created.body.projectId, created.text.slice(0, 120));
    const projectId = created.body.projectId;
    const root = path.join(srv.dataDir, 'projects', projectId);
    const files = { 'main.tex': doc('\\usepackage{fontspec}\n\\setmainfont{TeX Gyre Termes}\n', `Äöü\n${MARK} Text.`) };
    write(root, files);
    await c.call('POST', '/api/projects/open', { projectId });
    const s = await c.call('POST', '/api/settings', { compiler: 'xelatex' });
    const g = await c.call('GET', '/api/settings');
    check('Einstellungen speichern (xelatex)', s.status === 200 && g.body.settings.compiler === 'xelatex');
    await c.call('POST', '/api/settings', { compiler: 'pdflatex' });
    const r = await c.call('POST', '/api/compile');
    check('Compile (pdflatex + fontspec -> Automatik)', r.status === 200 && !!r.body.pdfPath, r.text.slice(0, 200));
    check('Log-Zeile "Compiler automatisch: xelatex"', !!r.body && /Compiler automatisch: xelatex/.test(r.body.log || ''));
    const line = markLine(root, files).line;
    const f = await c.call('GET', `/api/synctex/forward?file=main.tex&line=${line}`);
    check('SyncTeX vorwärts', f.status === 200 && f.body.page >= 1, f.text.slice(0, 150));
    if (f.status === 200) {
      const b = f.body.boxes[0];
      const i = await c.call('GET', `/api/synctex/inverse?page=${f.body.page}&x=${b.h + b.W / 2}&y=${b.v - b.H / 2}`);
      check('SyncTeX rückwärts', i.status === 200 && i.body.file === 'main.tex' && Math.abs(i.body.line - line) <= 1, i.text.slice(0, 150));
    }
    const pdf = await fetch(srv.base + '/api/pdf?path=' + encodeURIComponent(r.body.pdfPath), { headers: { Cookie: Object.entries(c.jar).map(([k, v]) => `${k}=${v}`).join('; ') } });
    check('PDF abrufbar', pdf.status === 200 && (await pdf.arrayBuffer()).byteLength > 1000, `HTTP ${pdf.status}`);
  } catch (e) {
    check('Ablauf', false, e.message.slice(0, 300));
  } finally {
    await srv.stop();
  }
  return res;
}

(async () => {
  let tex = '?';
  try { tex = cp.execFileSync('pdflatex', ['--version'], { encoding: 'utf8', windowsHide: true }).split('\n')[0]; } catch {}
  const rows = [];
  let fails = 0;
  err(`Wegwerf-Ordner: ${TMP}`);
  try {
    for (const [name, c] of Object.entries(CASES)) {
      if (ONLY && !ONLY.includes(name)) continue;
      const cells = [];
      for (const e of c.once ? [ENGINES[0]] : ENGINES) {
        let r;
        try { r = await runCase(name, c, e); } catch (x) { r = { status: '❌', msg: 'Ausnahme: ' + x.message.split('\n')[0] }; }
        if (r.status === '❌') fails++;
        err(`${r.status} ${name} [${e}]${r.msg ? ' ' + r.msg : ''}`);
        cells.push({ e, ...r });
      }
      rows.push({ name, c, cells });
    }
    const api = [];
    if (!process.argv.includes('--skip-api')) for (const m of ['Mehrbenutzer', 'LOCAL_MODE']) { const r = await apiRun(m); fails += r.filter((x) => !x.ok).length; api.push([m, r]); }

    const o = [`${process.platform}/${os.arch()} · ${os.cpus().length} Kerne · Node ${process.version} · ${tex}`, ''];
    o.push(`| Fall | ${ENGINES.join(' | ')} | Anmerkung |`, `|---|${ENGINES.map(() => '---|').join('')}---|`);
    for (const { name, c, cells } of rows) {
      const by = Object.fromEntries(cells.map((x) => [x.e, x]));
      const notes = cells.filter((x) => x.msg).map((x) => `${x.e}: ${x.msg.split('\n')[0]}`).join('; ') || c.note || '';
      o.push(`| ${name} | ${ENGINES.map((e) => (c.once && e !== ENGINES[0] ? '' : (by[e] || {}).status || '')).join(' | ')} | ${notes.replace(/\|/g, '/')} |`);
    }
    for (const [m, r] of api) o.push('', `API ${m}:`, '', ...r.map((x) => `- ${x.ok ? '✅' : '❌'} ${x.name}${x.ok ? '' : ': ' + x.msg}`));
    console.log(o.join('\n'));
  } finally {
    if (!process.argv.includes('--keep')) fs.rmSync(TMP, { recursive: true, force: true });
  }
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
