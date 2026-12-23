// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { showMessage } from './dialogs.js';
import { t } from './i18n.js';

// Zwischenablage mit Fallback: navigator.clipboard gibt es nur in sicheren Kontexten
// (https/localhost), nicht auf http://<server>:3077. Liefert true bei Erfolg.
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

// Cut/Copy/Paste des Editor-Kontextmenüs. Die Auswahl wird erst unmittelbar vor dem Schreiben
// gelesen: solange das Menü offen ist oder die Zwischenablage wartet, können andere den Text ändern.
export function editorClipboard(view, getPath) {
  const selection = () => view.state.selection.main;
  const selected = () => view.state.sliceDoc(selection().from, selection().to);
  const noCopy = async (keys) => {
    await showMessage({ title: t('Zwischenablage'), text: t`Kein Zugriff auf die Zwischenablage. Bitte ${keys} verwenden.` });
    view.focus(); // die Tastenkürzel wirken nur im Editor
  };
  return {
    async cut() {
      const path = getPath();
      const text = selected();
      if (!text) return;
      if (!(await copyText(text))) return noCopy(t('Strg+X'));
      // nur entfernen, was wirklich in der Zwischenablage steht
      if (getPath() !== path || view.state.readOnly || selected() !== text) return;
      view.dispatch(view.state.replaceSelection(''));
      view.focus();
    },
    async copy() {
      const text = selected();
      if (!text) return;
      if (!(await copyText(text))) return noCopy(t('Strg+C'));
      view.focus(); // der Rückfall in copyText nimmt den Fokus mit
    },
    async paste() {
      const path = getPath();
      let insert;
      try {
        insert = await navigator.clipboard.readText();
      } catch {
        // ohne https/localhost oder ohne Freigabe: Lesen geht nur über die Tastatur
        return noCopy(t('Strg+V'));
      }
      if (getPath() !== path || view.state.readOnly) return;
      view.dispatch(view.state.replaceSelection(insert));
      view.focus();
    },
  };
}

// Nicht übernommener Text: markierbar + Kopierknopf in #rescue-dialog, mehrere Einträge sammeln sich.
// Bewusst ohne .dialog-close: Escape (modals.js) soll den Text nicht versehentlich verwerfen.
export function offerText(message, text) {
  const dlg = document.getElementById('rescue-dialog');
  const items = document.getElementById('rescue-items');
  const p = Object.assign(document.createElement('p'), { textContent: message });
  const ta = Object.assign(document.createElement('textarea'), { value: text, readOnly: true, rows: 10 });
  ta.style.cssText = 'width:100%;box-sizing:border-box';
  ta.setAttribute('aria-label', message);
  const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'primary', textContent: t('Kopieren') });
  btn.addEventListener('click', async () => {
    const ok = await copyText(ta.value);
    btn.textContent = ok ? t('Kopiert') : t('Markiert – Strg+C drücken');
    if (!ok) ta.select();
  });
  const row = Object.assign(document.createElement('div'), { className: 'dialog-buttons' });
  row.append(btn);
  items.append(p, ta, row);
  document.getElementById('rescue-close').onclick = () => {
    items.replaceChildren();
    dlg.classList.add('hidden');
  };
  dlg.classList.remove('hidden');
}
