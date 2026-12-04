// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// "Öffnen mit" (#212): absoluter Dateipfad -> Projekt der lokalen Kopie + relativer Pfad.
const path = require('path');

const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);

// projects: [{ projectId, dir }] (dir absolut). Ergebnis { projectId, rel } oder null.
// Nur Pfade strikt innerhalb eines Projektordners; `..` wird vorher durch path.resolve aufgelöst.
function resolveOpenPath(abs, projects) {
  if (typeof abs !== 'string' || !path.isAbsolute(abs)) return null;
  const file = path.resolve(abs);
  for (const p of projects) {
    const dir = path.resolve(p.dir);
    if (fold(file).startsWith(fold(dir + path.sep))) return { projectId: p.projectId, rel: file.slice(dir.length + 1).split(path.sep).join('/') };
  }
  return null;
}

module.exports = { resolveOpenPath };
