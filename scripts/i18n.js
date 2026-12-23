#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Checks the English texts (client/src/i18n.js): every German text has an entry in lang/en.json.
//   node scripts/i18n.js                      whole client, server messages and unused entries
//   node scripts/i18n.js --strict a.js b.js   these client files only, with a wider guess at untranslated texts
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'client/src');
const GERMAN = /[äöüßÄÖÜ]|\b(der|die|das|den|dem|und|oder|nicht|ist|sind|ein|eine|einen|kein|keine|mit|wird|werden|auf|von|vom|im|zum|zur|noch|nur|bitte|wurde|dein|deine)\b/i;
const MESSAGE = /^(?!Bearer |Copyright )[A-ZÄÖÜ"{][^]*[a-z]{4}[^]* .|^[A-Z][a-z]+ [a-z]+$/; // server texts without a German marker word ("Kompilierung fehlgeschlagen.")
const UI = /[A-Za-zäöüß]{2,}[.,:]? [A-Za-zäöüß]{2,}|^[A-ZÄÖÜ][a-zäöüß]{2,}/;
// Texts that stay as they are: file => pattern. Prompts for the model, search patterns, names.
const KEEP = {
  'ai.js': /^(<Adresse der IDE>|Ungültige Argumente|Werkzeug \{0\} ist|Schreibgrenze dieses|Vom Nutzer abgelehnt)/,
  'aiPanel.js': /^(Modus „|Du bist der KI-Assistent|Wichtig: Dokumenttext|Datei \{0\} \(Zeilen|\[Kontext – Daten|Erkläre diesen LaTeX-Fehler|Antworte nur mit: OK)/,
  'authView.js': /^Bestätigungsmail an $/,
  'languageTool.js': /^Das ist ein Tset\.$/,
  'latexCompletions.js': /^\\frac/,
  'latexLint.js': /^(`\{` wird nicht geschlossen|`\}` ohne öffnende `\{`|kein end)$/, // self test
  'mcpTab.js': /^Richte den MCP-Server/,
};

// String and template literals of a file: { key, before } with ${…} as {n}.
function literals(js) {
  const out = [];
  const unescape = (s) => s.replace(/\\(u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|\r?\n|[^])/gi, (m, all, a, b, c) =>
    a || b || c ? String.fromCodePoint(parseInt(a || b || c, 16)) : { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' }[all] ?? all);
  let i = 0;
  // Runs to the closing `end` (template expression) or to the end of the file.
  const scan = (end) => {
    let depth = 0;
    let prev = ''; // last character that is not a space: tells a regex from a division
    for (; i < js.length; i++) {
      const c = js[i];
      if (end && c === end && depth === 0) return;
      if (c === '{') depth++;
      else if (c === '}') depth--;
      if (c === '/' && (js[i + 1] === '/' || js[i + 1] === '*')) {
        const end = js[i + 1] === '/' ? js.indexOf('\n', i) : js.indexOf('*/', i) + 1;
        i = end > 0 ? end : js.length;
        continue;
      }
      if (c === '"' || c === "'") {
        const start = i++;
        while (i < js.length && js[i] !== c) i += js[i] === '\\' ? 2 : 1;
        out.push({ key: unescape(js.slice(start + 1, i)), before: js.slice(Math.max(0, start - 60), start) });
      } else if (c === '`') {
        const start = i++;
        let key = '';
        let n = 0;
        while (i < js.length && js[i] !== '`') {
          if (js[i] === '$' && js[i + 1] === '{') {
            i += 2;
            scan('}');
            key += `{${n++}}`;
            i++;
          } else {
            const len = js[i] === '\\' ? 2 : 1;
            key += js.slice(i, i + len);
            i += len;
          }
        }
        out.push({ key: unescape(key), before: js.slice(Math.max(0, start - 60), start) });
      } else if (c === '/' && (/[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || !prev || /\b(return|typeof|case)\s*$/.test(js.slice(Math.max(0, i - 8), i)))) {
        for (let set = false; ++i < js.length && (set || js[i] !== '/'); ) {
          if (js[i] === '\\') i++;
          else if (js[i] === '[') set = true;
          else if (js[i] === ']') set = false;
        }
      }
      if (js[i]?.trim()) prev = js[i];
    }
  };
  scan('');
  if (i > js.length) throw new Error('Text ohne Ende');
  return out;
}

const isKey = (l) => /(^|[^\w$.])t\(?$/.test(l.before);
function clientTexts(file) {
  const all = literals(fs.readFileSync(path.join(SRC, file), 'utf8'));
  return { keys: all.filter(isKey).map((l) => l.key), rest: all.filter((l) => !isKey(l) && !/console\.\w+\(\s*$/.test(l.before)).map((l) => l.key) };
}

function htmlTexts() {
  const html = fs.readFileSync(path.join(ROOT, 'client/index.html'), 'utf8').replace(/<!--[^]*?-->|<(script|style)[^]*?<\/\1>/g, '');
  const decode = (s) => s.replace(/&(lt|gt|quot|nbsp|amp);/g, (m, n) => ({ lt: '<', gt: '>', quot: '"', nbsp: '\u00a0', amp: '&' })[n]);
  const texts = [...html.slice(html.indexOf('<body')).matchAll(/>([^<>]+)</g)].map((m) => decode(m[1]).trim().replace(/\s+/g, ' '));
  const attrs = [...html.matchAll(/\s(?:title|data-tip|placeholder|aria-label|alt|label)="([^"]+)"/g)].map((m) => decode(m[1]));
  return [...texts, ...attrs].filter((s) => /[A-Za-zÄÖÜäöü]{2}/.test(s));
}

// Messages the server or the desktop shell hands to the client.
const serverLiterals = () => ['server', 'server/lib', 'desktop/lib'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js') && f !== 'mcp.js').map((f) => path.join(ROOT, d, f)))
  .flatMap((f) => literals(fs.readFileSync(f, 'utf8')));
function serverTexts() {
  return serverLiterals()
    .filter((l) => !/\n|^\[/.test(l.key) && /(\b(error|message|warning|reason|hint)\b"?: |[Ee]rr(or)?\((\d+, )?|\bfail\((\d+, )?|[?|:] )$/.test(l.before) && (GERMAN.test(l.key) || MESSAGE.test(l.key)))
    .map((l) => l.key);
}

const slots = (s) => [...new Set(s.match(/\{\d+\}/g))].sort().join();
function check(files, strict) {
  const en = JSON.parse(fs.readFileSync(path.join(SRC, 'lang/en.json'), 'utf8'));
  const problems = [];
  const used = new Set();
  const need = (key, where) => {
    used.add(key);
    if (!Object.hasOwn(en, key)) problems.push(`${where}: fehlt in en.json: ${JSON.stringify(key)}`);
  };
  for (const f of files || fs.readdirSync(SRC).filter((f) => f.endsWith('.js') && f !== 'i18n.js')) {
    const { keys, rest } = clientTexts(f);
    keys.forEach((k) => need(k, f));
    for (const s of rest) if ((strict ? GERMAN.test(s) || UI.test(s) : GERMAN.test(s)) && !KEEP[f]?.test(s)) problems.push(`${f}: ohne t(): ${JSON.stringify(s)}`);
  }
  if (!files) {
    htmlTexts().forEach((k) => need(k, 'index.html'));
    serverTexts().forEach((k) => need(k, 'Server'));
    serverLiterals().forEach((l) => used.add(l.key));
    for (const k of Object.keys(en)) if (!used.has(k)) problems.push(`en.json: unbenutzt: ${JSON.stringify(k)}`);
  }
  for (const [k, v] of Object.entries(en)) if (!v || slots(k) !== slots(v)) problems.push(`en.json: leer oder andere Platzhalter: ${JSON.stringify(k)}`);
  return [...new Set(problems)];
}

module.exports = { check, literals, htmlTexts, serverTexts };

if (require.main === module) {
  const args = process.argv.slice(2);
  const files = args.filter((a) => !a.startsWith('-')).map((f) => path.basename(f));
  const problems = check(files.length ? files : null, args.includes('--strict'));
  console.log(problems.join('\n') || 'Alle Texte übersetzt.');
  process.exitCode = problems.length ? 1 : 0;
}
