// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #279: vor dem Beenden alle offenen Änderungen auf die Platte schreiben.

// flush() liefert die Dateien, die nicht geschrieben werden konnten; confirm(liste) -> true = trotzdem beenden.
// ponytail: die Zeitgrenze greift nur bei asynchronem Warten, ein hängender synchroner Schreibaufruf blockiert weiter.
function createSaver({ flush, confirm, ms = 5000 }) {
  let running = null;
  const once = async () => {
    let timer;
    let failed;
    try {
      failed = await Promise.race([flush(), new Promise((r) => (timer = setTimeout(r, ms, ['Zeitüberschreitung beim Speichern'])))]);
    } catch (e) {
      failed = [e.message];
    }
    clearTimeout(timer);
    return !failed.length || confirm(failed);
  };
  return () => running || (running = once().finally(() => (running = null)));
}

// before-quit anhalten, speichern, erst dann beenden.
function guardQuit(app, save, active = () => true) {
  app.on('before-quit', (e) => {
    if (!active()) return;
    e.preventDefault();
    save().then((ok) => ok && app.exit(0));
  });
}

// Windows-Abmelden/Herunterfahren löst kein before-quit aus (#282). Kein Dialog, kein Warten:
// flush() muss seine Schreibvorgänge synchron vor dem ersten await erledigen.
function guardSessionEnd(win, flush) {
  const now = () => {
    try {
      Promise.resolve(flush()).catch(() => {});
    } catch {}
  };
  win.on('query-session-end', now);
  win.on('session-end', now);
}

module.exports = { createSaver, guardQuit, guardSessionEnd };
