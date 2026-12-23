// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const fs = require('fs');
const path = require('path');
const { safeResolve, resolveEntry, assertUserPath, sameEntry } = require('./fsTree');

const INVALID_NAME_RE = /[\\/:*?"<>|]/;

function assertValidName(name) {
  const trimmed = (name || '').trim();
  if (!trimmed) throw new Error('Name darf nicht leer sein.');
  if (INVALID_NAME_RE.test(trimmed)) throw new Error('Name enthält ungültige Zeichen (\\ / : * ? " < > |).');
  return trimmed;
}

function toRel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

// Appends "_2", "_3", ... before the extension until a free name is found -
// used for uploads so dropping a same-named file never silently overwrites.
function uniqueDest(dir, name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let dest = path.join(dir, name);
  let i = 1;
  while (fs.existsSync(dest)) {
    i += 1;
    dest = path.join(dir, `${base}_${i}${ext}`);
  }
  return dest;
}

function createFolder(root, relPath) {
  const abs = assertUserPath(root, relPath);
  if (fs.existsSync(abs)) throw new Error('Ordner existiert bereits.');
  fs.mkdirSync(abs, { recursive: true });
  return toRel(root, abs);
}

function createFile(root, relPath) {
  const abs = assertUserPath(root, relPath);
  if (fs.existsSync(abs)) throw new Error('Datei existiert bereits.');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, '', 'utf8');
  return toRel(root, abs);
}

function renamePath(root, relPath, newName) {
  const safeName = assertValidName(newName);
  const abs = resolveEntry(root, relPath);
  assertUserPath(root, relPath);
  if (!fs.existsSync(abs)) throw new Error('Nicht gefunden.');
  const dest = path.join(path.dirname(abs), safeName);
  assertUserPath(root, path.relative(root, dest));
  // Nur Groß-/Kleinschreibung geändert: auf case-insensitiven Dateisystemen existiert dest (= abs) schon.
  if (fs.existsSync(dest) && !sameEntry(abs, dest)) throw new Error('Am Ziel existiert bereits eine Datei/ein Ordner mit diesem Namen.');
  fs.renameSync(abs, dest);
  return toRel(root, dest);
}

// Moves a file/folder into a different directory within the same project
// (drag&drop within the file tree). Distinct from renamePath, which only
// renames in place. Throws a conflict error (caller maps it to HTTP 409) if
// the destination already has an entry with that name and overwrite isn't
// set, so the client can ask "cancel or overwrite" before resubmitting.
function movePath(root, relPath, targetDir, overwrite) {
  const abs = resolveEntry(root, relPath);
  assertUserPath(root, relPath);
  if (!fs.existsSync(abs)) throw new Error('Nicht gefunden.');
  const destDirAbs = assertUserPath(root, targetDir || '', { allowRoot: true });
  if (!fs.existsSync(destDirAbs) || !fs.statSync(destDirAbs).isDirectory()) {
    throw new Error('Zielordner nicht gefunden.');
  }
  const dest = path.join(destDirAbs, path.basename(abs));
  // already there - no-op (sameEntry: the same folder spelled in another case on Windows/macOS)
  if (path.dirname(abs) === destDirAbs || sameEntry(abs, dest)) return toRel(root, abs);
  if (fs.statSync(abs).isDirectory()) {
    const absWithSep = abs + path.sep;
    if (destDirAbs === abs || destDirAbs.startsWith(absWithSep)) {
      throw new Error('Ein Ordner kann nicht in sich selbst oder einen eigenen Unterordner verschoben werden.');
    }
  }
  if (fs.existsSync(dest)) {
    if (!overwrite) {
      const err = new Error('Am Ziel existiert bereits eine Datei/ein Ordner mit diesem Namen.');
      err.conflict = true;
      err.isDir = fs.statSync(dest).isDirectory();
      throw err;
    }
    if (abs.startsWith(dest + path.sep)) throw new Error('Das Ziel enthält die Quelle und kann nicht ersetzt werden.');
    // Erst sichern, dann ersetzen (#251): der bisherige Inhalt geht in den Papierkorb.
    const backup = toTrash(root, dest);
    try {
      fs.renameSync(abs, dest);
    } catch {
      fs.renameSync(backup, dest);
      throw new Error('Verschieben fehlgeschlagen, es wurde nichts geändert.');
    }
    return toRel(root, dest);
  }
  fs.renameSync(abs, dest);
  return toRel(root, dest);
}

// trashPath for the UI: fs errors carry server paths, never pass them on.
function toTrash(root, abs) {
  try {
    return trashPath(root, toRel(root, abs));
  } catch {
    throw new Error('Sichern in den Papierkorb fehlgeschlagen, es wurde nichts geändert.');
  }
}

function deletePath(root, relPath) {
  const abs = assertUserPath(root, relPath);
  if (!fs.existsSync(abs)) throw new Error('Nicht gefunden.');
  toTrash(root, abs);
}

// Desktop sync deletes land in the project's .trash (hidden, not synced/compiled via isIgnored):
// a sync gone wrong must not destroy files for all members, binaries have no history.
// Dated buckets (.trash/deleted-<YYYY-MM-DD>/<rel>; the prefix keeps an old entry named like a date from counting as one) because rename keeps the mtime, which says nothing about the delete.
const trashDay = (now) => `deleted-${new Date(now).toISOString().slice(0, 10)}`;

function trashPath(root, relPath, now = Date.now()) {
  const abs = safeResolve(root, relPath);
  if (!fs.existsSync(abs) || abs === path.resolve(root)) throw new Error('Nicht gefunden.');
  const bucket = path.join(root, '.trash', trashDay(now));
  let dir = path.dirname(safeResolve(bucket, toRel(root, abs)));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Im Papierkorb liegt schon eine Datei, wo ein Ordner hin müsste (erst Datei „a“, dann „a/b“ gelöscht).
    dir = uniqueDest(bucket, 'doppelt');
    fs.mkdirSync(dir, { recursive: true });
  }
  const dest = uniqueDest(dir, path.basename(abs));
  fs.renameSync(abs, dest);
  return dest;
}

// Removes buckets past the deadline. Entries from before the buckets have no date:
// they move to today's bucket, so an update never deletes anything right away.
function purgeTrash(root, maxAgeDays = 30, now = Date.now()) {
  const trash = path.join(root, '.trash');
  if (!fs.existsSync(trash)) return;
  for (const entry of fs.readdirSync(trash, { withFileTypes: true })) {
    const abs = path.join(trash, entry.name);
    if (entry.isDirectory() && /^deleted-\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
      if (now - Date.parse(entry.name.slice(8)) > maxAgeDays * 86400000) fs.rmSync(abs, { recursive: true, force: true });
    } else {
      const dir = path.join(trash, trashDay(now));
      fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(abs, uniqueDest(dir, entry.name));
    }
  }
}

// Used both by drag&drop upload from the OS and by (future) file-picker upload.
// contentBase64 is the raw file bytes, base64-encoded client-side. overwrite:
// replace a same-named file (user chose so in the conflict dialog), else "_2".
function uploadFile(root, relDir, name, contentBase64, overwrite = false) {
  const safeName = assertValidName(name);
  const dirAbs = assertUserPath(root, relDir || '', { allowRoot: true });
  assertUserPath(root, path.relative(root, path.join(dirAbs, safeName)));
  fs.mkdirSync(dirAbs, { recursive: true });
  const exact = path.join(dirAbs, safeName);
  const dest = overwrite && !(fs.existsSync(exact) && fs.statSync(exact).isDirectory()) ? exact : uniqueDest(dirAbs, safeName);
  fs.writeFileSync(dest, Buffer.from(contentBase64, 'base64'));
  return toRel(root, dest);
}

module.exports = { createFolder, createFile, renamePath, movePath, deletePath, trashPath, purgeTrash, uploadFile };
