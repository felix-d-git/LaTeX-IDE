// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Ablauf nach "Jetzt aktualisieren": erst laden, dann speichern (#279), Fehler sichtbar machen (#277).
// Speichern direkt vor dem Start: während des Downloads wird weiter getippt, und save() beendet den Vault-Watcher.
// Liefert true, wenn der Installer läuft und die App sich beenden soll.
async function installUpdate({ download, save, launch, showError }) {
  try {
    const file = await download();
    if (save && !(await save())) return false;
    await launch(file);
    return true;
  } catch (e) {
    showError(`Das Update ist fehlgeschlagen: ${e.message}`);
    return false;
  }
}

module.exports = { installUpdate };
