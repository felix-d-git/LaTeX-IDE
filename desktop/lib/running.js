// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// #278: Gehört der belegte Port zur eigenen, schon laufenden App? Nur sie nimmt ihren Start-Schlüssel an.
async function isOwnServer(port, key) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/?k=${key}`, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
    return r.status === 302 && r.headers.getSetCookie().some((c) => c.startsWith(`lideLocal=${key};`));
  } catch {
    return false;
  }
}

module.exports = { isOwnServer };
