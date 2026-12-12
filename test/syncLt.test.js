// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// PDF→Code-Sprung (Projekt hinter Symlink/Junction, .cls-Treffer) und LanguageTool-URL ohne Schema.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');
const { toProjectPath, inverseInProject, decodeOutput, forward, inverse } = require('../server/lib/synctex');
const { compile } = require('../server/lib/compile');

const load = async (file) => {
  const { outputFiles } = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '../client/src', file)], bundle: true, format: 'esm', write: false, logLevel: 'silent',
  });
  return import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
};

const has = (cmd) => {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const hasTex = has('latexmk') && has('synctex');

test('normalizeLtUrl: localhost:8081 wird http://localhost:8081, API-Endung fällt weg', async () => {
  const { normalizeLtUrl, checkRequest } = await load('languageTool.js');
  assert.strictEqual(normalizeLtUrl('localhost:8081'), 'http://localhost:8081');
  assert.strictEqual(normalizeLtUrl(' 127.0.0.1:8081/ '), 'http://127.0.0.1:8081');
  assert.strictEqual(normalizeLtUrl('http://localhost:8081/v2/check'), 'http://localhost:8081');
  assert.strictEqual(normalizeLtUrl('https://lt.example.org/v2'), 'https://lt.example.org');
  assert.strictEqual(normalizeLtUrl(''), '');
  assert.strictEqual(checkRequest('localhost:8081', 'x', 'de-DE')[0], 'http://localhost:8081/v2/check');
});

test('diagnoseFetchError: Server antwortet (nur CORS falsch) vs. nicht erreichbar', async () => {
  const { diagnoseFetchError } = await load('languageTool.js');
  let asked;
  const up = await diagnoseFetchError('localhost:8081', async (u, o) => { asked = [u, o.mode]; return { type: 'opaque' }; });
  assert.deepStrictEqual(asked, ['http://localhost:8081/v2/languages', 'no-cors']);
  assert.match(up, /Server läuft.*--allow-origin ohne Wert/);
  const down = await diagnoseFetchError('localhost:8081', async () => { throw new TypeError('Failed to fetch'); });
  assert.match(down, /^keine Verbindung/);
});

test('toProjectPath: echter Pfad hinter Symlink, ./-Marke, fremde Dateien', () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-sync-'));
  fs.mkdirSync(path.join(real, 'kap'));
  fs.writeFileSync(path.join(real, 'main.tex'), '');
  fs.writeFileSync(path.join(real, 'kap', 'eins.tex'), '');
  const link = real + '-link';
  fs.symlinkSync(real, link, 'junction');
  try {
    const rp = fs.realpathSync(real).split(path.sep).join('/');
    assert.strictEqual(toProjectPath(link, `${rp}/./main.tex`), 'main.tex');
    assert.strictEqual(toProjectPath(link, `${rp}/./kap/eins.tex`), 'kap/eins.tex');
    assert.strictEqual(toProjectPath(link, path.join(rp, 'kap', 'eins.tex')), 'kap/eins.tex');
    assert.strictEqual(toProjectPath(link, 'kap/eins.tex'), 'kap/eins.tex');
    // Anderer (z. B. anders kodierter) Projektpfad vor der ./-Marke
    assert.strictEqual(toProjectPath(link, '/ganz/anders/./kap/eins.tex'), 'kap/eins.tex');
    assert.strictEqual(toProjectPath(link, '/usr/share/texlive/texmf-dist/tex/latex/base/article.cls'), null);
    assert.strictEqual(toProjectPath(link, `${rp}/./../geheim.tex`), null);
    // Erzeugte Dateien sind kein Sprungziel (Test-Matrix #120)
    fs.mkdirSync(path.join(real, '.latex-ide-out'));
    fs.writeFileSync(path.join(real, '.latex-ide-out', 'main.ind'), '');
    assert.strictEqual(toProjectPath(link, `${rp}/./.latex-ide-out/main.ind`), null);
  } finally {
    fs.rmSync(link, { force: true, recursive: false });
    fs.rmSync(real, { recursive: true, force: true });
  }
});

const skipTex = !hasTex && !process.env.REQUIRE_TEX && 'latexmk/synctex fehlt';

test('inverseInProject: Doppelklick im PDF findet die Zeile auch über einen Symlink', { skip: skipTex }, async () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-sync-'));
  const link = real + '-link';
  fs.symlinkSync(real, link, 'junction');
  try {
    fs.mkdirSync(path.join(real, 'kap'));
    fs.writeFileSync(path.join(real, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nErster Absatz.\n\n\\input{kap/eins}\n\\end{document}\n');
    fs.writeFileSync(path.join(real, 'kap', 'eins.tex'), '\\vspace*{5cm}\nKapiteltext.\n');
    const r = await compile(link, 'main.tex', {}, '.latex-ide-out', 120000);
    assert.ok(r.pdfPath, r.log.slice(-2000));
    const pdf = path.join(link, r.pdfPath);
    assert.deepStrictEqual(await inverseInProject(link, pdf, 1, 150, 134), { file: 'main.tex', line: 3 });
    const hit = await inverseInProject(link, pdf, 1, 150, 134 + 5 * 28.45 + 12);
    assert.strictEqual(hit.file, 'kap/eins.tex');
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(real, { recursive: true, force: true });
  }
});

test('inverseInProject: Umlaut und Leerzeichen im Projektpfad', { skip: skipTex }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide sync ä-'));
  try {
    fs.mkdirSync(path.join(root, 'kap'));
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nErster Absatz.\n\n\\input{kap/eins}\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'kap', 'eins.tex'), '\\vspace*{5cm}\nKapiteltext.\n');
    const r = await compile(root, 'main.tex', {}, '.latex-ide-out', 120000);
    assert.ok(r.pdfPath, r.log.slice(-2000));
    const pdf = path.join(root, r.pdfPath);
    assert.deepStrictEqual(await inverseInProject(root, pdf, 1, 150, 134), { file: 'main.tex', line: 3 });
    assert.strictEqual((await inverseInProject(root, pdf, 1, 150, 134 + 5 * 28.45 + 12)).file, 'kap/eins.tex');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// pdfTeX/XeTeX on Windows write cp1252 names into the .synctex, LuaTeX UTF-8 (#137).
test('decodeOutput: cp1252- und UTF-8-Zeilen gemischt', () => {
  const out = Buffer.concat([Buffer.from('Input:C:/p/./Kapitel '), Buffer.from([0xdc, 0x2f, 0xfc]), Buffer.from('ber.tex\nInput:C:/p/./h\u00e4.tex\n')]);
  assert.strictEqual(decodeOutput(out), 'Input:C:/p/./Kapitel \u00dc/\u00fcber.tex\nInput:C:/p/./h\u00e4.tex\n');
});

test('inverseInProject: Umlaut und Leerzeichen in Datei- und Ordnernamen im Projekt (#137)', { skip: skipTex }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-sync-'));
  try {
    fs.mkdirSync(path.join(root, 'Kapitel \u00dc'));
    fs.writeFileSync(path.join(root, 'Haupt \u00e4.tex'), '\\documentclass{article}\n\\begin{document}\nErster Absatz.\n\n\\input{"Kapitel \u00dc/\u00fcber eins"}\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'Kapitel \u00dc', '\u00fcber eins.tex'), '\\vspace*{5cm}\nKapiteltext.\n');
    for (const compiler of ['pdflatex', 'xelatex']) {
      const r = await compile(root, 'Haupt \u00e4.tex', { compiler }, '.latex-ide-out', 120000);
      assert.ok(r.pdfPath, r.log.slice(-2000));
      const pdf = path.join(root, r.pdfPath);
      assert.deepStrictEqual(await inverseInProject(root, pdf, 1, 150, 134), { file: 'Haupt \u00e4.tex', line: 3 }, compiler);
      assert.strictEqual((await inverseInProject(root, pdf, 1, 150, 134 + 5 * 28.45 + 12)).file, 'Kapitel \u00dc/\u00fcber eins.tex', compiler);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('forward + inverse: Umlaut im Pfad und PDF-Namen, Fehlertext ohne Serverpfade (#137, #183)', { skip: skipTex }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide sync \u00e4-'));
  try {
    fs.writeFileSync(path.join(root, 'Haupt \u00e4.tex'), '\\documentclass{article}\n\\begin{document}\nErster Absatz.\n\\end{document}\n');
    const r = await compile(root, 'Haupt \u00e4.tex', {}, '.latex-ide-out', 120000);
    assert.ok(r.pdfPath, r.log.slice(-2000));
    const pdf = path.join(root, r.pdfPath);
    assert.strictEqual((await forward(pdf, path.join(root, 'Haupt \u00e4.tex'), 3)).page, 1);
    assert.ok((await inverse(pdf, 1, 150, 134)).line >= 1);
    await assert.rejects(inverse(path.join(root, 'fehlt \u00e4.pdf'), 1, 1, 1), (e) => !e.message.includes(root) && !/fehlt/.test(e.message));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// #137: forward search reads the .synctex.gz itself (no ANSI argument conversion).
test('forward: .synctex.gz mit UTF-8- und cp1252-Namen, Zeilen-Nachbarschaft, Einheiten (ohne TeX)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-stx-'));
  try {
    const body = [
      'SyncTeX Version:1',
      'Input:1:C:/p/./Haupt.tex',
      'Input:2:C:/p/./\u00dcbung 1/kapitel \u00e4.tex', // UTF-8 (LuaTeX)
      'Input:3:C:/p/./\u00dcbung 1/zwei \u00e4.tex', // cp1252 (pdfTeX/XeTeX, Windows)
      'Output:pdf', 'Magnification:1000', 'Unit:1', 'X Offset:0', 'Y Offset:0', 'Content:',
      '{1', '[1,9:8799518,0:22609920,100,0', '(1,4:8799518,8865054:22609920,455111,127431', 'x2,3:9000000,8865054', 'k2,3:9100000,8865054:100', ')',
      '(1,5:8799518,9865054:22609920,455111,0', 'x3,7:9000000,9865054', ')', ']', '}1', '{2', '(1,6:100,200:300,400,50', 'x2,10:100,200', ')', '}2', '',
    ];
    const bufs = body.map((l, i) => Buffer.from(l + '\n', i === 3 ? 'latin1' : 'utf8'));
    fs.writeFileSync(path.join(dir, 'x.pdf'), '');
    fs.writeFileSync(path.join(dir, 'x.synctex.gz'), require('zlib').gzipSync(Buffer.concat(bufs)));
    const pdf = path.join(dir, 'x.pdf');
    const r = await forward(pdf, 'C:\\p\\\u00dcbung 1\\kapitel \u00e4.tex', 3);
    const f = (sp) => (sp / 65536) * (72 / 72.27);
    assert.strictEqual(r.page, 1);
    assert.ok(Math.abs(r.h - f(8799518)) < 1e-6 && Math.abs(r.v - f(8865054 + 127431)) < 1e-6, JSON.stringify(r));
    assert.ok(Math.abs(r.boxes[0].W - f(22609920)) < 1e-6 && Math.abs(r.boxes[0].H - f(455111 + 127431)) < 1e-6);
    // Zeile ohne eigene Records -> nächste Zeile (L+1 vor L-1), cp1252-Name
    assert.strictEqual((await forward(pdf, 'c:/p/\u00dcbung 1/zwei \u00e4.tex', 6)).page, 1);
    assert.strictEqual((await forward(pdf, 'C:/p/\u00dcbung 1/kapitel \u00e4.tex', 8)).page, 2);
    await assert.rejects(forward(pdf, 'C:/p/anders.tex', 1), /Keine passende/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('forward (JS) = synctex view: Umlaute/Leerzeichen, pdflatex + lualatex (#137)', { skip: skipTex }, async () => {
  for (const compiler of ['pdflatex', 'lualatex']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-sync-'));
    try {
      fs.mkdirSync(path.join(root, '\u00dcbung 1'));
      fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nErster Absatz.\n\nZweiter Absatz.\n\n\\input{"\u00dcbung 1/kapitel \u00e4"}\n\\end{document}\n');
      fs.writeFileSync(path.join(root, '\u00dcbung 1', 'kapitel \u00e4.tex'), '\\vspace*{5cm}\nKapiteltext.\n');
      const r = await compile(root, 'main.tex', { compiler }, '.latex-ide-out', 120000);
      assert.ok(r.pdfPath, r.log.slice(-2000));
      const pdf = path.join(root, r.pdfPath);
      // ASCII-Datei -> synctex.exe-Pfad (identisch, auch Leer-/\input-/\end-Zeilen)
      for (const line of [1, 3, 4, 5, 6, 7]) {
        const js = await forward(pdf, path.join(root, 'main.tex'), line);
        const out = execFileSync('synctex', ['view', '-i', `${line}:0:${path.join(root, 'main.tex')}`, '-o', path.basename(pdf)], { cwd: path.dirname(pdf), encoding: 'latin1' });
        const sy = Object.fromEntries(out.split(/\r?\n/).slice(0, 12).map((s) => s.split(/:(.*)/s)).filter((a) => a[1] !== undefined));
        assert.strictEqual(js.page, Number(sy.Page), compiler);
        for (const [a, b] of [[js.h, sy.h], [js.v, sy.v], [js.boxes[0].W, sy.W], [js.boxes[0].H, sy.H]]) {
          assert.ok(Math.abs(a - Number(b)) < 1, `${compiler} Zeile ${line}: ${a} vs ${b}`);
        }
      }
      // Datei im Ordner mit Umlaut/Leerzeichen (JS-Pfad, hier scheitert synctex.exe unter Windows): liegt unter Absatz 2
      const k = await forward(pdf, path.join(root, '\u00dcbung 1', 'kapitel \u00e4.tex'), 2);
      const m = await forward(pdf, path.join(root, 'main.tex'), 5);
      assert.ok(k.page === 1 && k.v > m.v + 100, `${compiler}: ${k.v} vs ${m.v}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  }
});

test('toProjectPath: Windows-Ausgabe von synctex (Backslashes, Laufwerk klein)', { skip: process.platform !== 'win32' && 'nur Windows' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lide sync ä-'));
  fs.mkdirSync(path.join(root, 'kap'));
  fs.writeFileSync(path.join(root, 'kap', 'ä b.tex'), '');
  try {
    const rp = fs.realpathSync(root);
    const lower = rp[0].toLowerCase() + rp.slice(1);
    assert.strictEqual(toProjectPath(root, `${rp}\\.\\kap\\ä b.tex`), 'kap/ä b.tex');
    assert.strictEqual(toProjectPath(root, `${lower.split('\\').join('/')}/./kap/ä b.tex`), 'kap/ä b.tex');
    assert.strictEqual(toProjectPath(root, `${lower}\\kap\\ä b.tex`), 'kap/ä b.tex');
    assert.strictEqual(toProjectPath(root, 'C:/texlive/2025/texmf-dist/tex/latex/base/article.cls'), null);
    assert.strictEqual(toProjectPath(root, 'Z:\\anderes\\main.tex'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
