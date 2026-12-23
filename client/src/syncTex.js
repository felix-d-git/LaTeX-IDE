// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { api } from './api.js';
import { showMessage } from './dialogs.js';
import { showView } from './mobileView.js';

const notify = (text, title = 'Fehler') => showMessage({ title, text });

export function setupSyncTex({ editorMgr, pdfViewer, getActivePath, onJumpToCode }) {
  const btnToPdf = document.getElementById('btn-sync-to-pdf');
  const btnToCode = document.getElementById('btn-sync-to-code');
  let lastPdfClick = null; // { page, x, y } in synctex bp units

  async function syncToPdf() {
    const path = getActivePath();
    if (!path) {
      notify('Bitte zuerst eine .tex-Datei öffnen.', 'Hinweis');
      return;
    }
    const line = editorMgr.view.state.doc.lineAt(editorMgr.view.state.selection.main.head).number;
    try {
      const { page, h, v, boxes } = await api.forwardSync(path, line);
      showView('pdf');
      pdfViewer.jumpToPoint(page, h, v, boxes);
    } catch (e) {
      notify('Sprung ins PDF fehlgeschlagen: ' + e.message);
    }
  }

  async function jumpFromPdfPoint(page, x, y) {
    lastPdfClick = { page, x, y };
    try {
      const { file, line } = await api.inverseSync(page, x, y);
      onJumpToCode(file, line);
    } catch (e) {
      notify('Sprung in den Code fehlgeschlagen: ' + e.message);
    }
  }

  async function syncToCode() {
    if (!lastPdfClick) {
      notify('Bitte zuerst eine Stelle im PDF doppelklicken.', 'Hinweis');
      return;
    }
    await jumpFromPdfPoint(lastPdfClick.page, lastPdfClick.x, lastPdfClick.y);
  }

  btnToPdf.addEventListener('click', syncToPdf);
  btnToCode.addEventListener('click', syncToCode);

  return { syncToPdf, syncToCode, handlePdfDoubleClick: jumpFromPdfPoint };
}
