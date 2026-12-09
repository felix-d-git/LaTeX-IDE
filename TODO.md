# TODO

## GUI-Prüfpunkte
- ⬜ trixie-Basis-Image (CI-Lauf auf Branch am 26.11.2026 grün): Image lokal bauen (`docker compose build --pull`) und starten → Login, Projekt öffnen, kompilieren, PDF erscheint; Export nach Word/Markdown (pandoc) klappt; `docker run --rm <image> cat /etc/os-release` zeigt `VERSION_CODENAME=trixie`
- ⬜ #212 macOS (ungetestet, nur Skript-Syntax geprüft): `install.command` ausführen → `~/Applications/LatexIDE/LatexIDE.app` entsteht; Starter öffnet Fenster; `.tex` per „Öffnen mit“ → App (Gatekeeper-Hinweis wegen ad-hoc-Signatur erwartbar)
