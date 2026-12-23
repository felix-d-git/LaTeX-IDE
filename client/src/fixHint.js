// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Heuristischer "Vermutlicher Fix" aus Fehlertext (+ Quellzeile, falls bekannt).
// ponytail: reine Regex-Tabelle, keine Syntaxanalyse; sonst leer -> keine Zeile.
import { t } from './i18n.js';

const count = (s, c) => s.split(c).length - 1;
const FIXES = [
  [/Missing \} inserted|Extra \}|Runaway argument|Paragraph ended before/, (m, src) =>
    src && count(src, '{') < count(src, '}') ? t('In dieser Zeile steht wahrscheinlich eine `}` zu viel.') : t('Es fehlt wahrscheinlich eine schließende `}` (Klammern prüfen).')],
  [/Missing \{ inserted/, () => t('Es fehlt wahrscheinlich eine öffnende `{`.')],
  [/Undefined control sequence/, (m, src) => {
    const cmd = src.match(/(\\[a-zA-Z@]+)\s*$/);
    return cmd ? t`Befehl ${cmd[1]} unbekannt – Tippfehler oder fehlendes \\usepackage.` : t('Befehl unbekannt – Tippfehler oder fehlendes \\usepackage.');
  }],
  [/Environment (\S+) undefined/, (m) => t`Umgebung ${m[1]} unbekannt – Tippfehler oder Paket mit \\usepackage laden.`],
  [/\\begin\{([^}]*)\}.*ended by \\end\{([^}]*)\}/, (m) => t`\\end{${m[1]}} fehlt (stattdessen steht \\end{${m[2]}}).`],
  [/Missing \$ inserted/, () => t('Mathe-Modus: Formel mit $…$ umschließen oder _ / ^ mit \\ escapen.')],
  [/File `([^']*)' not found/, (m) => t`Datei/Paket ${m[1]} fehlt – Name prüfen oder Paket installieren.`],
];

export function fixHint(message, src) {
  for (const [re, f] of FIXES) {
    const m = (message || '').match(re);
    if (m) return f(m, src || '');
  }
  return '';
}
