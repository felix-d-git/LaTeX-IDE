// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { buildTree, isTextFile } = require('./fsTree');

function flattenFiles(nodes, out = []) {
  for (const n of nodes) {
    if (n.type === 'dir') flattenFiles(n.children, out);
    else if (isTextFile(n.path)) out.push(n.path);
  }
  return out;
}

const MAX_PATTERN = 500; // Zeichen im Suchmuster
const MAX_LINE = 5000; // längere Zeilen werden nicht durchsucht (begrenzt Backtracking-Eingabe)
const SEARCH_TIMEOUT_MS = 5000;
const MAX_HITS = 1000; // Treffer je Suche; `more` am Ergebnis meldet weitere

function toRegex(query, { regex, caseSensitive, wholeWord }) {
  if (query.length > MAX_PATTERN) throw new Error(`Suchmuster zu lang (max. ${MAX_PATTERN} Zeichen).`);
  let pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // \b kennt nur ASCII-Wortzeichen: mit Unicode-Lookarounds sind ä/ö/ü/ß Wortzeichen.
  if (wholeWord) pattern = `(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`;
  return new RegExp(pattern, (caseSensitive ? 'g' : 'gi') + (wholeWord ? 'u' : ''));
}

// Synchroner Kern; läuft im Worker (searchWorker.js), nie im Haupt-Thread des Servers.
function searchProjectSync(root, query, opts = {}) {
  const results = Object.assign([], { more: false });
  if (!query) return results;
  const re = toRegex(query, opts);
  let hits = 0;
  for (const relPath of flattenFiles(buildTree(root))) {
    const lines = fs.readFileSync(path.join(root, relPath), 'utf8').split(/\r?\n/);
    for (let idx = 0; idx < lines.length && !results.more; idx++) {
      const lineText = lines[idx];
      if (lineText.length > MAX_LINE) continue;
      re.lastIndex = 0;
      let match;
      const matches = [];
      while ((match = re.exec(lineText)) !== null) {
        if (hits === MAX_HITS) {
          results.more = true;
          break;
        }
        hits++;
        matches.push({ col: match.index, length: match[0].length });
        if (match[0].length === 0) re.lastIndex++;
      }
      if (matches.length) results.push({ file: relPath, line: idx + 1, lineText, matches });
    }
    if (results.more) break;
  }
  return results;
}

// Regex-Suche im Worker mit hartem Timeout (ReDoS, #155): hängt das Muster, wird der Worker beendet.
async function searchProject(root, query, opts = {}, timeoutMs = SEARCH_TIMEOUT_MS) {
  if (!query) return Object.assign([], { more: false });
  toRegex(query, opts); // ungültige/zu lange Muster sofort ablehnen
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'searchWorker.js'), { workerData: { root, query, opts } });
    const timer = setTimeout(() => {
      w.terminate();
      reject(new Error('Suche abgebrochen: Zeitlimit überschritten (Muster zu aufwendig).'));
    }, timeoutMs);
    w.once('message', (m) => {
      clearTimeout(timer);
      w.terminate();
      m.error ? reject(new Error(m.error)) : resolve(Object.assign(m.results, { more: m.more }));
    });
    w.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function parseRefs(ext, content, relPath) {
  const labels = [];
  const bib = [];
  if (ext === '.tex') {
    for (const m of content.matchAll(/\\label\{([^}]+)\}/g)) labels.push(m[1]);
  } else {
    for (const m of content.matchAll(/@(\w+)\s*\{\s*([^,\s]+)\s*,([\s\S]*?)(?=\n\s*@|$)/g)) {
      if (/^(comment|string|preamble)$/i.test(m[1])) continue;
      // Titel mit einer Ebene verschachtelter Klammern ("{JEDEC} Standard"), Klammern danach entfernen.
      const title = (m[3].match(/\btitle\s*=\s*[{"]((?:[^{}"]|\{[^{}]*\})*)/i) || [])[1] || '';
      const author = (m[3].match(/\bauthor\s*=\s*[{"]((?:[^{}"]|\{[^{}]*\})*)/i) || [])[1] || '';
      bib.push([m[2], { title: title.replace(/[{}]/g, '').trim(), author: author.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim(), file: relPath }]);
    }
  }
  // Kopie: Teilstrings hielten sonst den ganzen Dateiinhalt im Cache.
  return JSON.parse(JSON.stringify({ labels, bib }));
}

// Ergebnis je Datei, gültig solange Änderungszeit und Größe gleich bleiben (#285).
const MAX_CACHED_REFS = 200000; // Labels + Bib-Einträge über alle Projekte
const refsCache = new Map(); // root -> Map(relPath -> Eintrag), ältestes Projekt zuerst

function cacheRefs(root, files) {
  refsCache.delete(root);
  refsCache.set(root, files);
  let total = 0;
  const sizes = [...refsCache].map(([key, m]) => {
    let n = 0;
    for (const e of m.values()) n += 1 + e.labels.length + e.bib.length;
    total += n;
    return [key, n];
  });
  for (const [key, n] of sizes) {
    if (total <= MAX_CACHED_REFS) break;
    refsCache.delete(key);
    total -= n;
  }
}

// Labels aus .tex und Bib-Keys aus .bib für \ref{}/\cite{}-Vorschläge und
// Insert > Citation/Cross reference.
async function collectRefs(root) {
  const cached = refsCache.get(root) || new Map();
  const files = flattenFiles(buildTree(root)).filter((f) => ['.tex', '.bib'].includes(path.extname(f).toLowerCase()));
  const entries = [];
  for (let i = 0; i < files.length; i += 32) {
    entries.push(...(await Promise.all(files.slice(i, i + 32).map(async (relPath) => {
      const abs = path.join(root, relPath);
      try {
        const { mtimeMs, size } = await fs.promises.stat(abs);
        const old = cached.get(relPath);
        if (old && old.mtimeMs === mtimeMs && old.size === size) return old;
        return { mtimeMs, size, ...parseRefs(path.extname(relPath).toLowerCase(), await fs.promises.readFile(abs, 'utf8'), relPath) };
      } catch (e) {
        if (e.code === 'ENOENT') return null; // inzwischen gelöscht
        throw e;
      }
    }))));
  }
  const seen = new Map(); // nur vorhandene Dateien: gelöschte fallen heraus
  const labels = new Set();
  const bibKeys = new Map();
  entries.forEach((e, i) => {
    if (!e) return;
    seen.set(files[i], e);
    for (const l of e.labels) labels.add(l);
    for (const [key, v] of e.bib) bibKeys.set(key, v);
  });
  cacheRefs(root, seen);
  return {
    labels: [...labels].sort(),
    bibKeys: [...bibKeys].map(([key, v]) => ({ key, ...v })).sort((a, b) => a.key.localeCompare(b.key)),
  };
}

module.exports = { searchProject, searchProjectSync, collectRefs };
