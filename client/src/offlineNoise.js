// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Which messages only say "server unreachable" (dropped while the offline banner shows)? Messages arrive
// already translated, so the fixed texts are compared through t() with their source.
import { t } from './i18n.js';

export function isOfflineNoise(msg) {
  const text = String(msg);
  // those two must reach the user (offline-konflikt is part of a file name, same in every language)
  if (text.includes(t('Offline – diese Datei wurde auf diesem Gerät noch nie geöffnet und ist daher nicht zwischengespeichert.')) || text.includes('offline-konflikt')) return false;
  return text.includes(t('Server nicht erreichbar und keine lokale Kopie vorhanden.')) || /offline|nicht erreichbar|not reachable|Failed to fetch/i.test(text);
}
