// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isIgnored, sameEntry } = require('./fsTree');
const { extractZip } = require('./unzip');

const TRASH_DIRNAME = '.trash';
const ARCHIVE_DIRNAME = '.archive';
const COPY_PREFIX = '.copy-'; // Kopie im Entstehen, noch kein Projekt
const STALE_COPY = /^\.copy-[0-9a-f]{16}$/; // exactly what copyProject creates
const INVALID_NAME_RE = /[\\/:*?"<>|]/;

function getLastModified(dir) {
  let max = 0;
  function walk(d, depth) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      if (isIgnored(entry.name)) continue;
      const abs = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6) walk(abs, depth + 1);
      } else {
        try {
          const mtimeMs = fs.statSync(abs).mtimeMs;
          if (mtimeMs > max) max = mtimeMs;
        } catch (e) {
          // file vanished mid-walk (e.g. temp file) - ignore
        }
      }
    }
  }
  walk(dir, 0);
  return max;
}

function listEntries(dir, exclude = []) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !exclude.includes(d.name) && !d.name.startsWith(COPY_PREFIX))
    .map((d) => {
      const root = path.join(dir, d.name);
      return { name: d.name, root, lastModified: getLastModified(root) };
    })
    .sort((a, b) => b.lastModified - a.lastModified);
}

// exclude: zusätzliche Ordner, die schon VOR der (teuren) lastModified-Berechnung wegfallen (z. B. 'users' beim Admin).
function listProjects(projectsDir, exclude = []) {
  return listEntries(projectsDir, [TRASH_DIRNAME, ARCHIVE_DIRNAME, ...exclude]);
}

// key: label key, distinct from an active project of the same name.
function listTrash(projectsDir) {
  return listEntries(path.join(projectsDir, TRASH_DIRNAME)).map((p) => ({ ...p, key: `${TRASH_DIRNAME}/${p.name}` }));
}

function listArchived(projectsDir) {
  return listEntries(path.join(projectsDir, ARCHIVE_DIRNAME)).map((p) => ({ ...p, key: `${ARCHIVE_DIRNAME}/${p.name}` }));
}

function assertValidName(name) {
  const trimmed = (name || '').trim();
  if (!trimmed) throw new Error('Projektname darf nicht leer sein.');
  // Nur neue Namen (#262). Bytes: Dateisysteme erlauben 255 je Ordnername, Rest bleibt für Suffixe.
  if (trimmed.length > 100 || Buffer.byteLength(trimmed) > 240) throw new Error('Projektname ist zu lang (höchstens 100 Zeichen).');
  if (INVALID_NAME_RE.test(trimmed)) throw new Error('Projektname enthält ungültige Zeichen (\\ / : * ? " < > |).');
  // Punkt-Ordner sind intern (.trash/.archive), 'users' ist der Konten-Ordner des Admins.
  if (trimmed.startsWith('.') || trimmed.toLowerCase() === 'users') throw new Error('Dieser Projektname ist reserviert (kein führender Punkt, nicht "users").');
  if (trimmed.endsWith('.')) throw new Error('Projektname darf nicht mit einem Punkt enden.');
  return trimmed;
}

// Bestehender Eintrag (Projekt/Papierkorb/Archiv) als Quelle: genau ein Pfadsegment direkt unter dir,
// keine internen Ordner. Schützt alle Quell-Operationen vor Path-Traversal (#144).
function childOf(dir, name) {
  const bad = typeof name !== 'string' || !name || name !== path.basename(name) || INVALID_NAME_RE.test(name)
    || ['.', '..', TRASH_DIRNAME, ARCHIVE_DIRNAME].includes(name) || name.toLowerCase() === 'users';
  const base = path.resolve(dir);
  const abs = bad ? null : path.resolve(base, name);
  if (!abs || path.dirname(abs) !== base) throw new Error('Ungültiger Projektname.');
  return abs;
}

// Projektname als Text in \title{…} (#254).
const TEX_WORDS = { '\\': '\\textbackslash{}', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}' };
const escapeTex = (s) => s.replace(/[\\{}$&#^_~%]/g, (c) => TEX_WORDS[c] || `\\${c}`);

function createProject(projectsDir, name) {
  const safeName = assertValidName(name);
  const root = path.join(projectsDir, safeName);
  if (fs.existsSync(root)) throw new Error('Ein Projekt mit diesem Namen existiert bereits.');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    `\\documentclass[11pt,a4paper]{article}
\\usepackage[utf8]{inputenc}
\\usepackage[T1]{fontenc}
\\usepackage[ngerman]{babel}

\\title{${escapeTex(safeName)}}
\\author{}
\\date{\\today}

\\begin{document}
\\maketitle

\\section{Einleitung}

\\end{document}
`,
    'utf8'
  );
  return root;
}

function uniqueDest(dir, name) {
  let destName = name;
  let dest = path.join(dir, destName);
  let i = 1;
  while (fs.existsSync(dest)) {
    i += 1;
    destName = `${name}_${i}`;
    dest = path.join(dir, destName);
  }
  return dest;
}

// Neues Projekt aus Zip-Bytes; Name = Zip-Name ohne .zip, bei Kollision Suffix _2, _3 ...
function importZip(projectsDir, zipName, buf, onTotal) {
  const base = (zipName || '').replace(/\.zip$/i, '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').slice(0, 100).trim() || 'Import';
  const root = uniqueDest(projectsDir, base);
  fs.mkdirSync(root, { recursive: true });
  try {
    extractZip(buf, root, onTotal);
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
  return root;
}

function trashProject(projectsDir, name) {
  const src = childOf(projectsDir, name);
  if (!fs.existsSync(src)) throw new Error('Projekt nicht gefunden.');
  const trashDir = path.join(projectsDir, TRASH_DIRNAME);
  fs.mkdirSync(trashDir, { recursive: true });
  const dest = uniqueDest(trashDir, name);
  fs.renameSync(src, dest);
  return dest;
}

function trashArchivedProject(projectsDir, name) {
  const src = childOf(path.join(projectsDir, ARCHIVE_DIRNAME), name);
  if (!fs.existsSync(src)) throw new Error('Projekt im Archiv nicht gefunden.');
  const trashDir = path.join(projectsDir, TRASH_DIRNAME);
  fs.mkdirSync(trashDir, { recursive: true });
  const dest = uniqueDest(trashDir, name);
  fs.renameSync(src, dest);
  return dest;
}

function restoreProject(projectsDir, name) {
  const src = childOf(path.join(projectsDir, TRASH_DIRNAME), name);
  if (!fs.existsSync(src)) throw new Error('Projekt im Papierkorb nicht gefunden.');
  const dest = uniqueDest(projectsDir, name);
  fs.renameSync(src, dest);
  return dest;
}

function deleteProjectPermanently(projectsDir, name) {
  const target = childOf(path.join(projectsDir, TRASH_DIRNAME), name);
  if (!fs.existsSync(target)) throw new Error('Projekt im Papierkorb nicht gefunden.');
  fs.rmSync(target, { recursive: true, force: true });
}

function renameProject(projectsDir, oldName, newName) {
  const safeName = assertValidName(newName);
  const src = childOf(projectsDir, oldName);
  const dest = path.join(projectsDir, safeName);
  if (!fs.existsSync(src)) throw new Error('Projekt nicht gefunden.');
  // Nur Groß-/Kleinschreibung geändert: dest = src auf case-insensitiven Dateisystemen.
  if (fs.existsSync(dest) && !sameEntry(src, dest)) throw new Error('Ein Projekt mit diesem Namen existiert bereits.');
  fs.renameSync(src, dest);
  return dest;
}

// Duplicates a project folder ("Copy project" action).
// Without an explicit newName, auto-suffixes "<name> (Copy)" / "(Copy 2)" / ...
// (dashboard quick-action); with one (Copy-project modal), uses that name exactly.
// Kopiert in einen eigenen versteckten Ordner und benennt ihn erst fertig um: bei Fehlern wird nur dieser entfernt.
async function copyProject(projectsDir, name, newName) {
  const src = childOf(projectsDir, name);
  if (!fs.existsSync(src)) throw new Error('Projekt nicht gefunden.');
  const freeDest = () => {
    if (newName) {
      const dest = path.join(projectsDir, assertValidName(newName));
      if (fs.existsSync(dest)) throw new Error('Ein Projekt mit diesem Namen existiert bereits.');
      return dest;
    }
    let dest = path.join(projectsDir, `${name} (Copy)`);
    for (let i = 2; fs.existsSync(dest); i++) dest = path.join(projectsDir, `${name} (Copy ${i})`);
    return dest;
  };
  freeDest(); // belegten Namen vor dem Kopieren ablehnen
  // Build-Ausgaben (aller Nutzer), Verlauf, Collab-Zustand und Papierkorb gehören nicht in die Kopie.
  const skip = new Set(['.latex-ide-out', '.latex-ide-history', '.latex-ide-yjs', '.trash']);
  const tmp = path.join(projectsDir, COPY_PREFIX + crypto.randomBytes(8).toString('hex'));
  fs.mkdirSync(tmp);
  try {
    await fs.promises.cp(src, tmp, { recursive: true, filter: (from) => !(path.dirname(from) === src && skip.has(path.basename(from))) });
    const dest = freeDest(); // ohne await bis zum Umbenennen: keine andere Anfrage dazwischen
    fs.renameSync(tmp, dest);
    return dest;
  } catch (e) {
    await fs.promises.rm(tmp, { recursive: true, force: true });
    throw e;
  }
}

function archiveProject(projectsDir, name) {
  const src = childOf(projectsDir, name);
  if (!fs.existsSync(src)) throw new Error('Projekt nicht gefunden.');
  const archiveDir = path.join(projectsDir, ARCHIVE_DIRNAME);
  fs.mkdirSync(archiveDir, { recursive: true });
  const dest = uniqueDest(archiveDir, name);
  fs.renameSync(src, dest);
  return dest;
}

function unarchiveProject(projectsDir, name) {
  const src = childOf(path.join(projectsDir, ARCHIVE_DIRNAME), name);
  if (!fs.existsSync(src)) throw new Error('Projekt im Archiv nicht gefunden.');
  const dest = uniqueDest(projectsDir, name);
  fs.renameSync(src, dest);
  return dest;
}

// Server start: remove what a crash left in the middle of a copy (#259). Real folders only, no links.
function removeStaleCopies(projectsDir) {
  let entries;
  try { entries = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory() || !STALE_COPY.test(e.name)) continue;
    try {
      fs.rmSync(path.join(projectsDir, e.name), { recursive: true, force: true });
    } catch (err) {
      console.error('[copy] Rest nicht löschbar:', e.name, err.message);
    }
  }
}

module.exports = {
  removeStaleCopies,
  TRASH_DIRNAME,
  ARCHIVE_DIRNAME,
  getLastModified,
  listProjects,
  listTrash,
  listArchived,
  createProject,
  copyProject,
  importZip,
  archiveProject,
  unarchiveProject,
  trashProject,
  trashArchivedProject,
  restoreProject,
  deleteProjectPermanently,
  renameProject,
  childOf,
};
