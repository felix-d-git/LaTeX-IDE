# LaTeX-IDE

Selbst gehostete LaTeX-IDE mit Live-Zusammenarbeit: Mehrbenutzer-Server mit
Weboberfläche und Desktop-App (Windows/macOS) mit lokaler Kopie und
Offline-Kompilieren. Kompiliert mit einer echten TeX-Live-Installation
(`latexmk`) statt eines Cloud-Compilers.

![Projekt öffnen, LaTeX mit Autovervollständigung tippen, kompilieren: das PDF erscheint rechts neben dem Editor](docs/media/hero.gif)

## So funktioniert's

Browser oder Desktop-App sprechen mit einem Node-Server: Texte laufen live über
Yjs/WebSocket, alles andere über REST, externe KI-Werkzeuge über MCP. Kompiliert
wird mit einer echten TeX-Live-Installation als externer Prozess; PDF und
SyncTeX-Daten gehen zurück in die Vorschau.

![Architektur: Browser oder Desktop-App, Node-Server mit Yjs-WebSocket, REST-API und MCP-Server, latexmk als externer Prozess, PDF und SyncTeX zurück zur Vorschau](docs/media/architecture.svg)

## Installation

Jeder kann einen eigenen LaTeX-IDE-Server betreiben. Der Server liefert die
Weboberfläche aus und bietet nach der Anmeldung die Desktop-App zum Download an
(Profil → „Desktop-App herunterladen") – mit der Adresse dieses Servers schon
eingebaut. Desktop-Apps holen ihre Updates von ihrem Server, der Server holt sie
aus den GitHub-Releases.

### Welche Datei brauche ich?

Alles liegt unter [Releases](https://github.com/felix-d-git/LaTeX-IDE/releases/latest).

| Ich will … | Datei | Voraussetzungen | Updates | Anleitung |
|---|---|---|---|---|
| einen **Server** für mehrere Konten (Linux, Raspberry Pi, Docker Desktop) | Source code bzw. `git clone`, dann `docker compose up -d --build` | Docker, 2 GB RAM (besser 4), ~8 GB Platte | Skript auf dem Host: Hinweis, Button im Web-UI oder nachts | [docs/INSTALL-DOCKER.md](docs/INSTALL-DOCKER.md) |
| einen **Server auf einem Windows-PC** ohne Docker | `LatexIDE-Setup.exe` → „Eigener Server auf diesem Rechner“ | Windows 10/11, ~8 GB | neues Setup drüber | [docs/INSTALL-WINDOWS.md](docs/INSTALL-WINDOWS.md) |
| die **Desktop-App** für einen bestehenden Server (offline arbeiten, lokal kompilieren) | aus der Weboberfläche (Profil → „Desktop-App herunterladen“), sonst `LatexIDE-Setup.exe` / `LatexIDE-macOS.zip` | Konto auf einem Server, Windows oder macOS, ~6 GB | automatisch über den eigenen Server | [docs/DESKTOP-APP.md](docs/DESKTOP-APP.md) |
| **100 % lokal** an einem Windows-Rechner, ohne Server und Konto | `LatexIDE-Setup.exe` → „Nur dieser Rechner (100 % lokal, ohne Konto)“ | Windows 10/11, ~8 GB | neues Setup drüber | [docs/INSTALL-WINDOWS.md](docs/INSTALL-WINDOWS.md#100--lokal-betrieb) |

- `LatexIDE-Setup.exe` enthält alle drei Windows-Varianten; das Setup fragt nach
  der Betriebsart. Die Dateinamen bleiben über alle Versionen gleich (Server und
  Desktop-Apps laden sie unter diesem Namen).
- Setup und macOS-Paket installieren TeX Live 2025 bzw. MacTeX (~5 GB), falls
  noch keines da ist. Das Docker-Image bringt TeX Live 2022 aus Debian mit oder
  hängt ein eigenes ein.
- Updates aller Varianten: [docs/UPDATES.md](docs/UPDATES.md).

### Öffentliches oder privates Repository

Alle Anleitungen funktionieren mit beidem. Solange das Repository privat ist:

- Herunterladen nur mit GitHub-Zugang zum Repository (`git clone` per SSH-Schlüssel
  oder Token).
- Der Server braucht einen Lese-Token (fine-grained, nur „Contents: Read-only“)
  für Update-Hinweis und Desktop-Downloads: `UPDATE_TOKEN` in `.env`,
  `GITHUB_TOKEN` in `.update.env` → [docs/UPDATES.md](docs/UPDATES.md#privates-repository).
- Ein fertiges Docker-Image (`ghcr.io`) gibt es erst bei öffentlichem Repository.

Ist das Repository öffentlich, entfallen Tokens und Zugang; vorhandene Tokens
können dann gelöscht werden.

### Optionale Dienste (`.env`)

- `LANGUAGETOOL_URL` — eigener [LanguageTool](https://languagetool.org)-Server
  (LGPL, z. B. das inoffizielle Docker-Image `erikvl87/languagetool`), etwa
  `http://languagetool:8010`. Dann bietet Einstellungen ▸ Spelling die
  Grammatikprüfung an; ohne Eintrag ist sie aus. Texte gehen nur an diesen
  Server. Die öffentliche API `api.languagetool.org` ist dafür ungeeignet und
  nicht voreingestellt: Ihre
  [Bedingungen](https://dev.languagetool.org/public-http-api) (Stand
  Oktober 2026) erlauben höchstens 20 KB Text pro Anfrage, untersagen
  automatisierte Anfragen und verlangen einen sichtbaren Link auf
  LanguageTool; die Texte gingen zudem an die LanguageTooler GmbH. Aktuelle
  Grenzen dort prüfen.
- LanguageTool auf dem eigenen Rechner: Einstellungen ▸ Spelling ▸
  „LanguageTool-URL (eigener Rechner)“, z. B. `http://localhost:8081`. Die
  Desktop-App fragt `<URL>/v2/check` über ihren lokalen Proxy an, im Web tut es
  der Browser direkt; der Server wird nicht gebraucht. Fürs Web muss
  LanguageTool mit `--allow-origin` ohne Wert laufen (unter Windows wird ein `*`
  zu einem Dateinamen, der Browser verwirft dann jede Antwort), z. B. `java -cp
  languagetool-server.jar org.languagetool.server.HTTPServer --port 8081
  --allow-origin`. Leer =
  Server-LanguageTool. Die Content-Security-Policy erlaubt dem Browser dafür
  nur `localhost` und `127.0.0.1`; ein LanguageTool auf einem anderen Rechner
  braucht seine Adresse in `CSP_CONNECT_SRC`.
- `CSP_REPORT_ONLY` — `1` liefert die Content-Security-Policy nur als
  `Content-Security-Policy-Report-Only` aus (gestufte Einführung, z. B. nach
  einem Update): Der Browser blockiert nichts, meldet Verstöße aber in seiner
  Konsole und an den Server, der sie einmal je Verstoß als `[csp] gemeldet: …`
  ins Log schreibt (`docker compose logs | grep '\[csp\]'`). Bleibt das Log
  ruhig, den Eintrag wieder entfernen und neu starten. Ohne Eintrag wird die
  CSP durchgesetzt. Clickjacking-Schutz (`X-Frame-Options`), `nosniff` und
  `Referrer-Policy: same-origin` gelten in beiden Fällen.
- `CSP_CONNECT_SRC` — weitere Ziele, die der Browser direkt abfragen darf
  (CSP `connect-src`), mit Leerzeichen getrennt, z. B.
  `https://languagetool.example.com`. Auch für den KI-Assistenten mit einem
  Cloud-Anbieter im Web (z. B. `https://api.openai.com`; der Anbieter muss
  CORS erlauben). Lokale Modelle (Ollama, LM Studio) auf `localhost` gehen
  ohne Eintrag, Ollama braucht dann `OLLAMA_ORIGINS=<Adresse der IDE>`; die
  Desktop-App braucht beides nicht.
- `PANDOC` — Pfad zu Pandoc (GPL, läuft als externer Prozess) für
  File ▸ Download ▸ Markdown/HTML. Im fertigen Image von ghcr.io und
  standardmäßig im selbst gebauten Docker-Image enthalten
  ([docs/INSTALL-DOCKER.md](docs/INSTALL-DOCKER.md#fertiges-image-nur-bei-öffentlichem-repository));
  ohne Pandoc meldet der Export einen Fehler. Benötigt Pandoc ≥ 2.15 (Ubuntu
  20.04/Debian 11 liefern ältere Versionen, dann Pandoc von pandoc.org installieren).
- `COMPILE_TIMEOUT_MS` — Zeitlimit pro Kompiliervorgang (Standard `600000`
  = 10 min). Danach beendet der Server latexmk samt pdflatex/biber und meldet
  „Zeitlimit überschritten“, etwa bei einer Endlosschleife im Dokument; die
  Warteschlange für alle anderen Nutzer läuft weiter.
- Literatur: Zotero (API-Key pro Nutzer, Einstellungen ▸ References), DOI über
  doi.org, `.bib` per Upload oder URL. Der Server braucht dafür Internetzugang.
  Der Zotero-API-Key wird auf dem Server gespeichert (`auth-data.json` im
  Datenordner) und nur für Abrufe bei `api.zotero.org` verwendet; beim Anlegen
  nur Lesezugriff erteilen.

### Verschluesselte Daten (optional)

Mit `DATA_KEY` (32 Byte, hex/base64; `node server/lib/vault.js keygen`) und `VAULT_DIR`
liegen alle Nutzerdaten nur verschluesselt (AES-256-GCM, Dateinamen als HMAC) in `VAULT_DIR`.
`DATA_DIR` ist dann ein fluechtiges Arbeitsverzeichnis (z. B. tmpfs): der Server entschluesselt
beim Start dorthin und spiegelt Aenderungen entprellt zurueck. Falscher Schluessel = Start
bricht ab. Bestehende Daten einmalig uebernehmen:
`DATA_KEY=… VAULT_DIR=… node server/lib/vault.js encrypt <alter-Datenordner>` (Klartext bleibt, danach selbst loeschen).
`VAULT_DIR` darf nicht in `DATA_DIR` liegen (und umgekehrt) und muss beschreibbar sein, sonst bricht der Start ab;
ohne Docker `DATA_DIR` dafuer explizit setzen (Standard ist die Repo-Wurzel).
Nicht gespiegelt: Build-Ausgaben, `desktop/`, `texlive`. Ohne Schluessel kein Zugriff: Schluessel separat sichern.

### Entwicklung (ohne Docker)

```
start.bat        (Windows)
./start.sh       (Linux/macOS)
```

Braucht Node 26 und TeX Live (`latexmk`, `synctex`) im `PATH`. Danach im Browser
`http://localhost:3077` aufrufen; selbst öffnet sich der Browser nur im Lokalmodus
(`LOCAL_MODE=1`).

## Funktionen

### Fehler finden und anspringen

Das Fehler-Panel zeigt Meldungen aus dem Kompilierlauf; ein Klick springt im
Editor an die betroffene Zeile.

![Fehler-Panel: Klick auf die Meldung springt im Editor zur fehlerhaften Zeile](docs/media/errors.gif)

### SyncTeX: Code und PDF verbinden

Vorwärts (Cursor im Code → Stelle im PDF) per Button, rückwärts per Doppelklick
im PDF.

![SyncTeX: Cursorposition im Code im PDF markieren und per Doppelklick im PDF zurück zur Codestelle springen](docs/media/synctex.gif)

### Zusammen schreiben

Mehrere Nutzer bearbeiten dasselbe Dokument gleichzeitig; Änderungen und
Cursor der anderen erscheinen live.

![Echtzeit-Zusammenarbeit: Alice und Bob schreiben gleichzeitig im selben Dokument, der Cursor des anderen ist sichtbar](docs/media/collab.gif)

### Überblick

- Dateibaum (links), Editor mit Tabs (Mitte, CodeMirror 6 + LaTeX-Highlighting),
  PDF-Vorschau (rechts, PDF.js)
- Live-Sync beim Tippen (Yjs), Speichern auf Platte nach 0,5 s
- Kompilieren-Button → ruft `latexmk -pdf` im Projektordner auf, Log-Ansicht
  in der PDF-Spalte zeigt Fehler/Warnungen
- Haupt-Datei umschaltbar (Doppelklick auf eine `.tex`-Datei im Baum)
- **Projektweite Suche** (Strg+Shift+F oder Button oben): Suche
  über alle Textdateien, mit Regex/Groß-Klein/Ganzes-Wort-Optionen (Ersetzen nur per Strg+F in der geöffneten Datei)
- **Strg+F** in der aktiven Datei: eingebaute CodeMirror-Suche/Ersetzung
- **Live-Sync bei externen Änderungen**: Ein Dateisystem-Watcher erkennt
  Änderungen, die *nicht* über die eigene Speicherfunktion erfolgt sind (z.B.
  wenn Claude Code direkt Dateien im Projektordner bearbeitet), lädt den
  neuen Inhalt automatisch nach und markiert die geänderten Zeilen kurz gelb
  im Editor.

## Accounts / Login

Kein offenes Registrierungsformular - neue Konten entstehen ausschließlich
über einen Einladungslink, den der Admin unter Profil ▸ Server-Verwaltung
erzeugt und manuell verschickt (WhatsApp/Mail/…). Details:

- **Erster Start:** `.env` aus `.env.example` kopieren, `ADMIN_EMAIL`/
  `ADMIN_PASSWORD` und `PUBLIC_URL` (Adresse für Einladungs-/Reset-Links; ohne: Links nur für localhost und die Hosts in `ALLOWED_HOSTS`, sonst keine Mail-Links) setzen.
  Ohne `ADMIN_PASSWORD` legt der Server den Admin `admin` mit einem zufälligen Einmal-Passwort an und
  schreibt es nur in die Datei `initial-admin-password.txt` im Datenordner (bei verschlüsselten Daten
  in `VAULT_DIR`, Docker: im eingebundenen Ordner auf dem Host); die Konsole nennt nur den Pfad. Bis
  dieses Passwort nach dem ersten Login geändert ist, beantwortet der Server alles außer der
  Passwortänderung mit 403 (auch Desktop-/MCP-Tokens und Websockets), danach wird die Datei gelöscht.
  Fehlt die Datei vorher, erzeugt der nächste Start ein neues Einmal-Passwort. Ein Admin, der noch das
  frühere öffentliche Fallback-Passwort hat, bekommt beim nächsten Start ebenso ein Einmal-Passwort;
  seine Sitzungen enden, seine Desktop- und MCP-Tokens werden widerrufen (Desktop-App neu verbinden).
  `ADMIN_*` wirken nur beim allerersten Start (leerer Datenordner). Der Sitzungs-Schlüssel wird beim ersten Start
  erzeugt und im Datenordner (`.session-secret`) gespeichert.
- **Projekt-Isolation:** Der Admin behält den bestehenden `projects/`-Ordner
  unverändert. Jeder eingeladene Nutzer bekommt
  eine eigene, isolierte Projektsammlung unter `projects/users/<id>/` - Konten
  sehen sich gegenseitig nicht.
- **Passwort vergessen:** Reset-Link läuft über `/api/auth/forgot-password`.
  Ohne SMTP-Konfiguration (`SMTP_HOST` etc. in `.env`) wird der Link nur in
  der Konsole und in `mail-outbox.log` ausgegeben (lokaler Testbetrieb) -
  sobald SMTP gesetzt ist, wird tatsächlich gemailt.
- **Angemeldet bleiben:** Normale Session-Cookie (Datei-Store, überlebt
  Neustarts), Checkbox beim Login steuert nur die Cookie-Lebensdauer (Browser-
  Sitzung vs. 30 Tage).
- **CSRF-Schutz:** Double-Submit-Cookie-Pattern für alle verändernden
  Requests, zusätzlich `SameSite=Lax`-Cookies.
- **Security-Header** (`server/lib/securityHeaders.js`, Server und
  Desktop-App, jede Antwort): Content-Security-Policy ohne Inline-Skripte und
  `eval` (nur WebAssembly für pdf.js), `X-Frame-Options: DENY` bzw.
  `frame-ancestors 'none'` gegen Clickjacking (nur `/api/pdf` und `/api/raw`
  darf die IDE selbst einbetten), `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: same-origin`. Verstöße meldet der Browser an
  `/csp-report` (Server-Log). Gestufte Einführung per `CSP_REPORT_ONLY=1`.
- **Session-Store:** eigener Datei-Store (`server/lib/sessionStore.js`),
  schreibt atomar (Temp-Datei + Rename). Scheitert unter Windows das
  Verlängern einer Session (`EPERM` beim Rename), bleibt die Session gültig.
- **Noch nicht umgesetzt (bewusst zurückgestellt):** Google-/OAuth-Login -
  siehe "Bekannte Grenzen" unten.

## KI/MCP

Externe KI-Tools (Claude Desktop/Code, Cursor) arbeiten mit ihrem eigenen Abo an deinen Projekten – die IDE ist dafür ein MCP-Server (`POST /mcp`, Streamable HTTP, zustandslos).

1. Einstellungen → Reiter „MCP“: Name, Einzelrechte und Projekte wählen → „Token erstellen“. Der Token (`lmcp_…`) wird nur einmal angezeigt, der Server speichert nur den Hash. Rechte und Projektauswahl lassen sich dort später ändern, ohne neuen Token; Widerrufen ebenfalls.
2. Einzelrechte: `read`, `comment`, `edit`, `create`, `delete`, `move`, `compile` (standardmäßig aus – Kompilieren ist langsam und belastet den Server). Pro Projekt einstellbar. Nie mehr als dein eigener Zugriff; als Reviewer höchstens `read` + `comment`. Details: [docs/MCP.md](docs/MCP.md).
3. Claude Code: `claude mcp add --transport http latex https://<server>/mcp --header "Authorization: Bearer <token>"`
4. Claude Desktop / Cursor (Konfigurationsdatei, ggf. über `npx mcp-remote`):
   ```json
   { "mcpServers": { "latex": { "command": "npx", "args": ["-y", "mcp-remote", "https://<server>/mcp", "--header", "Authorization: Bearer <token>"] } } }
   ```

Werkzeuge je Recht: `read`: `list_projects`, `project_tree`, `outline`, `read_file` (max. 400 Zeilen), `search`, `get_errors`; `comment`: `add_comment`, `suggest_change`; `edit`: `edit_file`; `create`: `create_file` (Text oder base64); `delete`: `delete_file`; `move`: `move_file`; `compile`: `compile` (startet asynchron) + `compile_status`. Änderungen laufen über das Yjs-Dokument bzw. den Datei-Watcher, offene Editoren sehen sie live.

## Architektur

```
server/   Express + WebSocket-Server, Datei-API, Compile-API (latexmk),
          Suche, chokidar-Watcher mit Echo-Unterdrückung
client/   Vanilla-JS-Frontend (CodeMirror 6, PDF.js), gebündelt mit esbuild
projects/ lokale Testprojekte (nicht Teil des eigentlichen Tools)
```

Kein Framework-Overhead, keine Cloud-Abhängigkeit — bewusst so gehalten,
damit sich das Ganze später 1:1 auf den Raspberry Pi oder einen anderen
Rechner kopieren lässt (Node.js ist plattformunabhängig; einzige externe
Voraussetzung ist eine installierte TeX-Distribution im `PATH` der
Zielmaschine).

## Bekannte Grenzen (MVP, Stand jetzt)

- Bilddateien werden als Vorschau angezeigt, bearbeiten lassen sich nur
  Textdateien.
- **Google-Login:** bewusst zurückgestellt, bis der Raspberry-Pi-Deploy mit
  Portweiterleitung/echter Domain steht - Google OAuth verlangt eine
  öffentlich erreichbare HTTPS-Redirect-URI, die auf reinem `localhost` nicht
  funktioniert.

## Lizenz

Copyright (C) 2026 felix-d-git and LaTeX-IDE contributors

Freie Software unter der GNU Affero General Public License, ausschließlich
Version 3 (`AGPL-3.0-only`), siehe [LICENSE](LICENSE). Sie wird OHNE JEDE
GEWÄHRLEISTUNG bereitgestellt (Abschnitte 15 und 16 der Lizenz). Das gilt für
alle Versionen, Tags und Commits dieses Repositorys, auch für die vor Einführung
der Datei `LICENSE` (u. a. `v0.1.0` und `legacy-local`).

Ausnahme: `server/lib/luaSandbox.lua` steht unter `AGPL-3.0-only OR MIT`. Das
Skript ist eigenständig, nutzt nur die öffentliche Lua-Schnittstelle und wird nie
mit `luatex-core.lua`/luaotfload zusammengeführt oder in ein `.fmt` eingebacken.

- Drittkomponenten und ihre Lizenzen:
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), im laufenden Programm unter
  `/licenses` (Help ▸ Licenses). Software im Docker-Image:
  [docs/INSTALL-DOCKER.md](docs/INSTALL-DOCKER.md#drittsoftware-im-docker-image).
- SBOM: Jedes Release enthält `LatexIDE-<tag>.spdx.json` (SPDX, per `npm sbom` aus
  dem ausgelieferten Stand ohne Dev-/Optional-Pakete, siehe
  `.github/workflows/release.yml`). Sie umfasst nur die npm-Pakete; Node.js und
  Electron/Chromium des Windows-Pakets stehen mit Version in
  `LICENSES-INSTALLER.txt`. Das Docker-Image hat seine eigene SBOM
  `latex-ide-image-<tag>.spdx.json` mit cosign-Bundle (`.sigstore.json`), prüfbar per
  `cosign verify-blob --bundle latex-ide-image-<tag>.spdx.json.sigstore.json
  --certificate-identity-regexp 'https://github.com/felix-d-git/LaTeX-IDE/'
  --certificate-oidc-issuer https://token.actions.githubusercontent.com latex-ide-image-<tag>.spdx.json`.
- Quellcode: Jede Instanz verweist unter `/source` (Help ▸ Source code) auf
  ihren Quellcode in diesem Repository: aus einem Git-Checkout gestartet auf
  dessen Commit, sonst (Docker-Image, Installer) auf den Tag ihrer Version.
  Wer eine veränderte Fassung betreibt oder weitergibt, setzt `SOURCE_URL` auf
  den eigenen Quellcode (AGPL Abschnitt 13 bzw. 6, siehe `.env.example`);
  läuft ein Checkout mit lokalen Änderungen oder einem Commit, der auf keinem
  GitHub-Remote liegt, ohne `SOURCE_URL`, warnen Server-Log und ein Hinweis für
  Admins.
- TeX, Pandoc und andere GPL-Programme laufen als externe Prozesse (bloße
  Zusammenstellung). Ausnahme: `server/lib/luaSandbox.lua` ist ein Startskript,
  das LuaLaTeX in seinen eigenen Lua-Interpreter lädt (`lualatex --lua=…`),
  also im selben Prozess wie LuaTeX (GPL-2.0-or-later) und luaotfload
  (GPL-2.0-only). Es ist ein eigenständiges Werk, nutzt nur deren öffentliche
  Lua-Schnittstelle und wird als getrennte Datei ausgeliefert, nie in ein
  Format eingebacken.
- Beiträge: [CONTRIBUTING.md](CONTRIBUTING.md), Urheber: [AUTHORS](AUTHORS).

## Marken

TeX ist eine Marke der American Mathematical Society. Overleaf ist eine Marke
der Digital Science UK Limited. Dieses Projekt ist eine
unabhängige Eigenentwicklung, kein Fork von Overleaf, und steht in keiner
Verbindung zu Overleaf oder Digital Science. Zotero ist eine eingetragene Marke
der Corporation for Digital Scholarship; die IDE greift nur über die
Zotero-Web-API auf Bibliotheken zu und steht in keiner Verbindung zur
Corporation for Digital Scholarship. Weitere genannte Namen können Marken
ihrer jeweiligen Inhaber sein.
