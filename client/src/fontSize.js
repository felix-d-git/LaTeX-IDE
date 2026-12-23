// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Editor-Schriftgröße (#270): gespeichert als „14.5px“, Altwerte ohne Einheit oder außer Grenzen werden begrenzt.
export const FONT_SIZE = { min: 8, max: 40, step: 0.5, def: 14.5 };

export function fontSizePx(value) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(String(value ?? ''));
  const n = m ? Number(m[1]) : FONT_SIZE.def;
  return `${Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, n))}px`;
}
