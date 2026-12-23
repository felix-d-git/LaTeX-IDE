// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import en from './lang/en.json';

// The German text in the code is the key, lang/en.json holds the English one: "Datei {0} gelöscht".
// theme-init.js picks the language (setting, else browser) and puts it on <html lang>.
export const LANG_KEY = 'latex-ide-lang-v1';
export const lang = (typeof document !== 'undefined' && document.documentElement?.lang) === 'en' ? 'en' : 'de';
export const locale = lang === 'en' ? 'en-GB' : 'de-DE';

const fill = (text, values) => text.replace(/\{(\d+)\}/g, (m, i) => (i in values ? String(values[i]) : m));
export const createT = (dict) => (text, ...values) => {
  const key = Array.isArray(text) ? text.reduce((out, part, i) => `${out}{${i - 1}}${part}`) : text;
  return fill(dict && Object.hasOwn(dict, key) ? dict[key] : key, values);
};
// t('Speichern'), t`Datei ${name} gelöscht`
export const t = createT(lang === 'en' ? en : null);

// Finished texts from the server ("Datei a.tex nicht gefunden."): exact entry, else the entry whose
// fixed parts match. Unknown texts stay as they are.
export const createServerT = (dict) => {
  const translate = createT(dict);
  let patterns;
  const tr = (text) => {
    if (!dict || typeof text !== 'string' || Object.hasOwn(dict, text)) return typeof text === 'string' ? translate(text) : text;
    patterns ||= Object.keys(dict)
      .filter((k) => /\{\d+\}/.test(k) && k.replace(/\{\d+\}/g, '').trim().length > 5)
      .sort((a, b) => b.replace(/\{\d+\}/g, '').length - a.replace(/\{\d+\}/g, '').length)
      .map((k) => {
        const order = [];
        const src = k.split(/\{(\d+)\}/).map((p, i) => (i % 2 ? (order.push(Number(p)), '([^]*?)') : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
        return { k, order, re: new RegExp(`^${src}$`) };
      });
    for (const { k, order, re } of patterns) {
      const m = re.exec(text);
      if (!m) continue;
      const values = [];
      order.forEach((n, i) => (values[n] = /\s.*\.$/.test(m[i + 1]) ? tr(m[i + 1]) : m[i + 1])); // a slot can hold a whole message ("Zotero: …")
      return translate(k, ...values);
    }
    return text;
  };
  return tr;
};
export const tServer = createServerT(lang === 'en' ? en : null);

// index.html is German; runs once at the start, while the page holds nothing but its own texts.
const ATTRS = ['title', 'data-tip', 'placeholder', 'aria-label', 'alt', 'label'];
export function translatePage(root, translate = t) {
  const walk = (el) => {
    for (const a of ATTRS) if (el.hasAttribute(a)) el.setAttribute(a, translate(el.getAttribute(a)));
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
    for (const n of el.childNodes) {
      if (n.nodeType === 1) walk(n);
      else if (n.nodeType === 3 && n.data.trim()) {
        const key = n.data.trim().replace(/\s+/g, ' ');
        const out = translate(key);
        if (out !== key) n.data = n.data.match(/^\s*/)[0] + out + n.data.match(/\s*$/)[0];
      }
    }
  };
  walk(root);
}
if (lang === 'en' && document.body) translatePage(document.body);

export function setLang(value) {
  localStorage.setItem(LANG_KEY, value);
  location.reload(); // texts are read when the modules load; edits survive in IndexedDB (collab.js)
}
