// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #276: Gliederung, verbatim in der Rechtschreibprüfung, „Mit KI erklären“, Projektwechsel beim Laden.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const esbuild = require('esbuild');
const { loadCollab } = require('./_collabClient');

async function load(file) {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(__dirname, '../client/src', file)], bundle: true, format: 'esm', write: false, logLevel: 'silent' });
  return import('data:text/javascript,' + encodeURIComponent(outputFiles[0].text));
}
const lines = (...l) => l.join('\n');

test('Gliederung: Kurztitel mit Klammern, verbatim, \\LaTeX, geschweifte Klammern', async () => {
  globalThis.document = { cookie: '', documentElement: { style: {} } };
  const { parseOutline } = await load('outline.js');
  const got = parseOutline(lines(
    String.raw`\section[Kurz [1]]{Lang}`,
    String.raw`\begin{verbatim}`, String.raw`\section{Nein}`, String.raw`\end{verbatim}`,
    String.raw`\begin{lstlisting}[language=TeX]`, String.raw`\section{Nein}`, String.raw`\end{lstlisting}`,
    String.raw`\begin{minted}{latex}`, String.raw`\section{Nein}`, String.raw`\end{minted}`,
    String.raw`% \begin{verbatim}`,
    String.raw`\section{Das \LaTeX{} System}`,
    String.raw`\subsection{Menge \{a\} Ende}`,
  ));
  assert.deepStrictEqual(got.map((i) => [i.title, i.line]), [['Lang', 1], ['Das LaTeX System', 12], ['Menge {a} Ende', 13]]);
});

test('LanguageTool: verbatim ist Markup, Positionen bleiben', async () => {
  globalThis.document = { cookie: '', documentElement: { style: {} } };
  const { annotate } = await load('languageTool.js');
  const text = lines('Vorher.', String.raw`\begin{verbatim}`, 'Tset % x', String.raw`\end{verbatim}`, 'Nachher.', String.raw`\begin{minted}{py}`, 'Fheler', String.raw`\end{minted}`);
  const a = annotate(text);
  assert.strictEqual(a.map((p) => p.text ?? p.markup).join(''), text);
  const checked = a.map((p) => p.text || '').join('');
  assert.doesNotMatch(checked, /Tset|Fheler/);
  assert.match(checked, /Vorher\.[\s\S]*Nachher\./);
});

test('Projektwechsel während des Ladens: gleichnamige Datei öffnet im neuen Projekt', async () => {
  const { mod } = await loadCollab();
  const epochs = [];
  globalThis.fetch = () => new Promise((resolve) => epochs.push((projectId) => resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ projectId, epoch: 'e' }) })));
  const old = mod.openSession('main.tex');
  old.catch(() => {});
  mod.setCollabProject('q');
  const neu = mod.openSession('main.tex');
  assert.notStrictEqual(neu, old);
  assert.strictEqual(epochs.length, 2);
  epochs[1]('q');
  const s = await neu;
  epochs[0]('p'); // verspätete Antwort des alten Projekts
  await assert.rejects(old, /gewechselt/);
  assert.strictEqual(mod.getSession('main.tex'), s);
});

test('Gliederung bleibt bei sehr vielen Verbatim-Blöcken schnell', async () => {
  const { parseOutline } = await load('outline.js');
  const t = performance.now();
  const got = parseOutline('\\begin{verbatim}x\\end{verbatim}\n'.repeat(15000) + '\\section{Ende}');
  assert.deepStrictEqual(got.map((i) => [i.title, i.line]), [['Ende', 15001]]);
  assert.ok(performance.now() - t < 3000);
});
