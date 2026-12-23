// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #256: Node-Fehler tragen absolute Serverpfade. Der Client bekommt feste deutsche Texte, die Details stehen nur im Log.
const path = require('path');

const FS_TEXT = {
  ENOENT: 'Datei nicht gefunden.',
  EEXIST: 'Eine Datei oder ein Ordner mit diesem Namen existiert bereits.',
  EACCES: 'Zugriff verweigert.',
  EPERM: 'Zugriff verweigert.',
  EBUSY: 'Die Datei wird gerade verwendet.',
  EISDIR: 'Das ist ein Ordner, keine Datei.',
  ENOTDIR: 'Ein Teil des Pfads ist kein Ordner.',
  ENOTEMPTY: 'Der Ordner ist nicht leer.',
  ENAMETOOLONG: 'Name oder Pfad zu lang.',
  ENOSPC: 'Kein Speicherplatz mehr frei.',
};
const GENERIC = 'Dateisystemfehler (Details im Server-Log).';

// util.inspect verdoppelt Backslashes, Windows vergleicht ohne Groß-/Kleinschreibung.
const norm = (s) => {
  const t = s.replace(/\\+/g, '/');
  return process.platform === 'win32' ? t.toLowerCase() : t;
};

function errorText(message) {
  const text = String(message);
  // "ENOENT: no such file or directory, open '…'" bzw. "spawn x ENOENT" bzw. "[ERR_FS_…]"
  const code = (text.match(/\b(E[A-Z0-9_]+): [a-z]/) || text.match(/^spawn .* (E[A-Z]+)$/) || [])[1];
  const hidden = [process.env.DATA_DIR || '', path.join(__dirname, '..', '..')].filter(Boolean).map((d) => norm(path.resolve(d)));
  if (!code && !hidden.some((d) => norm(text).includes(d))) return text;
  console.error('[fehler]', text);
  return FS_TEXT[code] || GENERIC;
}

// Zentral für alle JSON-Antworten mit "error", auch die der einzelnen Routen.
function safeErrors(req, res, next) {
  const json = res.json.bind(res);
  res.json = (body) => json(body && typeof body.error === 'string' ? { ...body, error: errorText(body.error) } : body);
  next();
}

module.exports = { errorText, safeErrors };
