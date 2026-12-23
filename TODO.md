# TODO

## GUI-Prüfpunkte
- ⬜ #243 Lizenzen/Quellcode (Windows und macOS, Electron-App): Help ▸ Licenses und Help ▸ Source code → Standardbrowser zeigt Lizenztext bzw. GitHub, kein 403
- ⬜ #244 macOS: nach `install.command` liegen `LICENSE.electron` und `LICENSES.chromium.html` in `~/Applications/LatexIDE/`
- ⬜ trixie-Basis-Image (CI-Lauf auf Branch am 26.11.2026 grün): Image lokal bauen (`docker compose build --pull`) und starten → Login, Projekt öffnen, kompilieren, PDF erscheint; Export nach Word/Markdown (pandoc) klappt; `docker run --rm <image> cat /etc/os-release` zeigt `VERSION_CODENAME=trixie`
- ⬜ #212 macOS (ungetestet, nur Skript-Syntax geprüft): `install.command` ausführen → `~/Applications/LatexIDE/LatexIDE.app` entsteht; Starter öffnet Fenster; `.tex` per „Öffnen mit“ → App (Gatekeeper-Hinweis wegen ad-hoc-Signatur erwartbar)
- ⬜ README-Animationen (#232): README auf GitHub öffnen → hero.gif + 3 Feature-GIFs laufen, architecture.svg animiert, im Dark Mode lesbar
- ⬜ MCP stdio Desktop (#126 Phase 3): Desktop-App → Einstellungen → MCP-Client → lokalen Server hinzufügen (z. B. `npx -y @modelcontextprotocol/server-everything`) → Bestätigungsdialog zeigt Befehl; nach „Erlauben" erscheinen Werkzeuge im KI-Chat; App schließen → kein verwaister node-Prozess (Windows: Enkelprozesse von npx prüfen)
- ⬜ MCP OAuth (#126 Phase 4b, Web mit `PUBLIC_URL`): Remote-MCP-Server mit OAuth hinzufügen → „Anmelden" öffnet Anbieter-Login → Rückkehrseite „Anmeldung abgeschlossen" → Status „verbunden", Werkzeuge nutzbar
- ⬜ Compiler-Wahl (#120): Einstellungen → Compiler XeLaTeX, Seite neu laden → bleibt XeLaTeX
- ⬜ Engine-Erkennung (#120): Projekt auf pdfLaTeX, `\usepackage{fontspec}` einfügen, kompilieren → Log zeigt `[LaTeX-IDE] Compiler automatisch: xelatex`; beurteilen, ob ein UI-Hinweis fehlt
- ⬜ Umlaut-Pfade (#120): `Kapitel Ü/über eins.tex` per `\input` einbinden, Strg+Klick im PDF → springt in diese Datei (nicht in `.latex-ide-out/…`)
- ⬜ Erster Fehler (#120): `\undefinedA` + `\undefinedB`, „Bei erstem Fehler stoppen" an → genau eine Fehlerkarte
- ⬜ Docker (#120/#121, auf FELIXHP kein Docker): `docker compose build --pull` mit `TEXLIVE=apt`, im Container `node scripts/bench/test-matrix.js` und `node scripts/bench/compile-bench.js --quick` → Exit 0, Zeiten mit #121-Kommentar vergleichen
