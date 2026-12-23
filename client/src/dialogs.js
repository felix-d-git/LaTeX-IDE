// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Ersatz für prompt/confirm/alert (Electron kennt kein prompt, #250): ein einziges Dialog-Element
// (#app-dialog). Fokusfalle und Esc liefert modals.js, Enter = OK über das Formular.

import { t } from './i18n.js';

const $ = (id) => document.getElementById(id);
const required = (v) => (v.trim() ? '' : t('Bitte etwas eingeben.'));
let queue = Promise.resolve(); // parallele Aufrufe nacheinander

function open({ title, text = '', label, value = '', validate, okText = 'OK', cancel = true, danger = false }) {
  const run = () =>
    new Promise((resolve) => {
      const dialog = $('app-dialog');
      const form = $('app-dialog-form');
      const input = $('app-dialog-input');
      const error = $('app-dialog-error');
      const ok = $('app-dialog-ok');
      const hasInput = label !== undefined;
      const setError = (msg) => {
        error.textContent = msg;
        error.classList.toggle('hidden', !msg);
        input.setAttribute('aria-invalid', String(!!msg));
      };
      const done = (result) => {
        form.onsubmit = form.onclick = input.oninput = $('app-dialog-cancel').onclick = $('app-dialog-close').onclick = null;
        dialog.classList.add('hidden');
        resolve(result);
      };

      $('app-dialog-title').textContent = title;
      $('app-dialog-text').textContent = text;
      $('app-dialog-text').classList.toggle('hidden', !text);
      $('app-dialog-field').classList.toggle('hidden', !hasInput);
      $('app-dialog-label').textContent = label || '';
      input.value = value;
      setError('');
      ok.textContent = okText;
      ok.className = danger ? 'danger' : 'primary';
      $('app-dialog-cancel').classList.toggle('hidden', !cancel);

      form.onsubmit = (e) => {
        e.preventDefault();
        const msg = hasInput ? validate(input.value) : '';
        if (msg) {
          setError(msg);
          input.focus();
        } else done(hasInput ? input.value : true);
      };
      // Zweiter Klick eines Doppelklicks darf nicht den nachfolgenden Dialog bestätigen.
      form.onclick = (e) => { if (e.detail > 1) e.preventDefault(); };
      input.oninput = () => setError('');
      $('app-dialog-cancel').onclick = $('app-dialog-close').onclick = () => done(hasInput ? null : false);

      dialog.classList.remove('hidden');
      setTimeout(() => {
        if (hasInput) {
          input.focus();
          input.select();
        } else ok.focus();
      }, 0);
    });
  const result = queue.then(run);
  queue = result.catch(() => {});
  return result;
}

// → eingegebener Text oder null. validate(value) liefert den Fehlertext ('' = gültig).
export const askText = ({ title, label = '', value = '', validate = required, okText }) =>
  open({ title, label, value, validate, okText });

// → true/false
export const askConfirm = ({ title, text, okText, danger }) => open({ title, text, okText, danger });

// Meldungen, die der Filter als Rauschen erkennt, entfallen (main.js: offline reicht das Banner).
let isNoise = () => false;
export const setMessageFilter = (fn) => { isNoise = fn; };

// erfüllt nach OK (oder Schließen)
export const showMessage = ({ title, text }) => (isNoise(text) ? Promise.resolve() : open({ title, text, cancel: false }).then(() => {}));

// Solange ein Aufruf läuft (z. B. seine Rückfrage offen ist), tun weitere nichts → false.
export function once(fn) {
  let busy = false;
  return async (...args) => {
    if (busy) return false;
    busy = true;
    try {
      return await fn(...args);
    } finally {
      busy = false;
    }
  };
}
