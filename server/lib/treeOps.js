// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const fs = require('fs');
const path = require('path');
const { safeResolve, resolveEntry, assertUserPath, assertNewNames, sameEntry, isIgnored } = require('./fsTree');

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
  assertNewNames(root, abs);
  fs.mkdirSync(abs, { recursive: true });
  return toRel(root, abs);
}

function createFile(root, relPath) {
  const abs = assertUserPath(root, relPath);
  if (fs.existsSync(abs)) throw new Error('Datei existiert bereits.');
  assertNewNames(root, abs);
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
  assertNewNames(root, dest);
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

// Copy within the project (#294), same guards as movePath; never follows links, never overwrites (uniqueDest),
// internal/ignored names stay behind. checkSpace(bytes) throws before anything is written.
// ponytail: synchronous on the main thread, as dirSize; go async if huge folders ever stall the server.
function copyPath(root, relPath, targetDir, checkSpace = () => {}) {
  const abs = resolveEntry(root, relPath);
  assertUserPath(root, relPath);
  if (!noLinks(root, abs)) throw new Error('Verknüpfungen werden nicht kopiert.');
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) throw new Error('Nicht gefunden.');
  const destDirAbs = assertUserPath(root, targetDir || '', { allowRoot: true });
  if (!noLinks(root, destDirAbs) || !fs.lstatSync(destDirAbs, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Zielordner nicht gefunden.');
  }
  // sameEntry: also the folder spelled in another case on Windows/macOS
  for (let d = destDirAbs; d.length > path.resolve(root).length; d = path.dirname(d)) {
    if (sameEntry(d, abs)) throw new Error('Ein Ordner kann nicht in sich selbst oder einen eigenen Unterordner kopiert werden.');
  }

  // Read the whole source first: size for the quota, and the copy can't pick up itself.
  const dirs = [];
  const files = [];
  let bytes = st.isFile() ? st.size : 0;
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(abs, rel), { withFileTypes: true })) {
      if (isIgnored(e.name) || e.name.toLowerCase().startsWith('.latex-ide')) continue;
      const child = path.join(rel, e.name);
      if (e.isDirectory()) {
        dirs.push(child);
        walk(child);
      } else if (e.isFile()) {
        files.push(child);
        bytes += fs.statSync(path.join(abs, child)).size;
      }
    }
  };
  if (st.isDirectory()) walk('');

  const dest = uniqueDest(destDirAbs, path.basename(abs));
  assertUserPath(root, path.relative(root, dest));
  assertNewNames(root, dest);
  checkSpace(bytes);
  if (!st.isDirectory()) {
    fs.copyFileSync(abs, dest, fs.constants.COPYFILE_EXCL);
    return toRel(root, dest);
  }
  fs.mkdirSync(dest); // throws if taken, so the cleanup below only ever removes our own folder
  try {
    for (const rel of dirs) fs.mkdirSync(path.join(dest, rel));
    for (const rel of files) fs.copyFileSync(path.join(abs, rel), path.join(dest, rel), fs.constants.COPYFILE_EXCL);
  } catch (e) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw e;
  }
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
const BUCKET_RE = /^deleted-(\d{4}-\d{2}-\d{2})(?:_\d+)?$/;

// true: no symlink/junction on the way from base down to abs (a missing tail is fine).
function noLinks(base, abs) {
  let p = base;
  for (const seg of path.relative(base, abs).split(path.sep).filter(Boolean)) {
    p = path.join(p, seg);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return true;
    if (st.isSymbolicLink()) return false;
    if (!st.isDirectory()) return true;
  }
  return true;
}

// <root>/.trash only if it is a real folder: nothing is listed, moved or deleted through a link.
function realTrash(root) {
  const trash = path.join(root, '.trash');
  return fs.lstatSync(trash, { throwIfNoEntry: false })?.isDirectory() ? trash : null;
}

// The layout <bucket>/<original path> is what restoreTrash reads, so a taken slot gets a further
// bucket (deleted-<day>_2) instead of a renamed file.
function trashPath(root, relPath, now = Date.now()) {
  const abs = safeResolve(root, relPath);
  if (!fs.existsSync(abs) || abs === path.resolve(root)) throw new Error('Nicht gefunden.');
  if (fs.lstatSync(path.join(root, '.trash'), { throwIfNoEntry: false }) && !realTrash(root)) throw new Error('Der Papierkorb ist kein Ordner.');
  for (let n = 1; ; n++) {
    const dest = safeResolve(path.join(root, '.trash', trashDay(now) + (n > 1 ? `_${n}` : '')), toRel(root, abs));
    try {
      if (fs.existsSync(dest) || !noLinks(root, path.dirname(dest))) throw new Error('belegt');
      fs.mkdirSync(path.dirname(dest), { recursive: true }); // wirft, wenn eine Datei einen Ordnernamen belegt
    } catch (e) {
      if (n >= 1000) throw e;
      continue;
    }
    fs.renameSync(abs, dest);
    return dest;
  }
}

// Removes buckets past the deadline. Entries from before the buckets have no date:
// they move to today's bucket, so an update never deletes anything right away.
function purgeTrash(root, maxAgeDays = 30, now = Date.now()) {
  const trash = realTrash(root);
  if (!trash) return;
  for (const entry of fs.readdirSync(trash, { withFileTypes: true })) {
    const abs = path.join(trash, entry.name);
    const bucket = BUCKET_RE.exec(entry.name);
    if (entry.isDirectory() && bucket) {
      if (now - Date.parse(bucket[1]) > maxAgeDays * 86400000) fs.rmSync(abs, { recursive: true, force: true });
    } else {
      const dir = path.join(trash, trashDay(now));
      if (!noLinks(trash, dir)) continue;
      fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(abs, uniqueDest(dir, entry.name));
    }
  }
}

// Files in the trash: id = path below .trash, path = where it was, deletedAt = day or null.
// Links are neither followed nor listed; build files (never restorable) are left out.
function listTrash(root) {
  const trash = realTrash(root);
  if (!trash) return [];
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(trash, rel), { withFileTypes: true })) {
      const id = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(id);
      if (!e.isFile()) continue;
      const slash = id.indexOf('/');
      const bucket = slash > 0 && BUCKET_RE.exec(id.slice(0, slash));
      const orig = bucket ? id.slice(slash + 1) : id;
      if (orig.split('/').some((s) => isIgnored(s) || s.toLowerCase().startsWith('.latex-ide'))) continue;
      out.push({ id, path: orig, deletedAt: bucket ? bucket[1] : null, size: fs.statSync(path.join(trash, id)).size });
    }
  };
  walk('');
  return out.sort((a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || '') || a.path.localeCompare(b.path));
}

// Back to the original path, never over something that exists (err.conflict -> HTTP 409).
function restoreTrash(root, id) {
  const item = listTrash(root).find((e) => e.id === id); // only names that are really in the list
  if (!item) throw new Error('Nicht im Papierkorb gefunden.');
  const dest = assertUserPath(root, item.path);
  const conflict = (msg) => Object.assign(new Error(msg), { conflict: true });
  if (!noLinks(root, path.dirname(dest))) throw new Error('Der Zielordner ist eine Verknüpfung, es wurde nichts geändert.');
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
  } catch {
    throw conflict(`Für „${item.path}“ liegt inzwischen eine Datei dort, wo ein Ordner hin müsste. Bitte zuerst umbenennen oder löschen.`);
  }
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw conflict(`„${item.path}“ ist inzwischen wieder vorhanden. Bitte die vorhandene Datei zuerst umbenennen oder löschen.`);
  const trash = path.join(root, '.trash');
  const src = path.join(trash, item.id);
  fs.renameSync(src, dest);
  for (let dir = path.dirname(src); dir !== trash; dir = path.dirname(dir)) {
    try { fs.rmdirSync(dir); } catch { break; } // nicht leer
  }
  return item.path;
}

// Permanent. rmSync removes links inside the trash, not what they point to.
function emptyTrash(root) {
  const trash = realTrash(root);
  if (!trash) return;
  for (const name of fs.readdirSync(trash)) fs.rmSync(path.join(trash, name), { recursive: true, force: true });
}

// Used both by drag&drop upload from the OS and by (future) file-picker upload.
// contentBase64 is the raw file bytes, base64-encoded client-side. overwrite:
// replace a same-named file (user chose so in the conflict dialog), else "_2".
function uploadFile(root, relDir, name, contentBase64, overwrite = false) {
  const safeName = assertValidName(name);
  const dirAbs = assertUserPath(root, relDir || '', { allowRoot: true });
  assertUserPath(root, path.relative(root, path.join(dirAbs, safeName)));
  const exact = path.join(dirAbs, safeName);
  const dest = overwrite && !(fs.existsSync(exact) && fs.statSync(exact).isDirectory()) ? exact : uniqueDest(dirAbs, safeName);
  assertNewNames(root, dest);
  fs.mkdirSync(dirAbs, { recursive: true });
  fs.writeFileSync(dest, Buffer.from(contentBase64, 'base64'));
  return toRel(root, dest);
}

module.exports = { createFolder, createFile, renamePath, movePath, copyPath, deletePath, trashPath, purgeTrash, listTrash, restoreTrash, emptyTrash, noLinks, uploadFile };
