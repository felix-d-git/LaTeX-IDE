// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Ablauf nach "Jetzt aktualisieren": erst speichern (#279), Fehler sichtbar machen (#277).
// Liefert true, wenn der Installer läuft und die App sich beenden soll.
async function installUpdate({ save, run, showError }) {
  try {
    if (save && !(await save())) return false;
    await run();
    return true;
  } catch (e) {
    showError(`Das Update ist fehlgeschlagen: ${e.message}`);
    return false;
  }
}

module.exports = { installUpdate };
