// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Reine Zoom-Rechnung fuer Strg + Mausrad (#210): ~10 % pro Raste, Grenzen 25-300 %.
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 3;
const STEP = 1.1;

// Seitenfeld: ganze Zahl von 1 bis total, sonst null.
export const parsePage = (text, total) => {
  const n = /^\s*\d+\s*$/.test(text) ? Number(text) : 0;
  return n >= 1 && n <= total ? n : null;
};

export function wheelScale(scale, deltaY) {
  if (!deltaY) return scale;
  const next = deltaY < 0 ? scale * STEP : scale / STEP;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
}
