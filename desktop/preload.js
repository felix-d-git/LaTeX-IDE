// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Minimale Brücke: die Seite erfährt, dass sie in der Desktop-App läuft, und erreicht die lokalen MCP-Server (stdio, #126).
// Kein Node-Zugriff; der Hauptprozess erlaubt nur feste Operationen (desktop/main.js).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lideDesktop', { shell: 'electron', mcp: (op, arg) => ipcRenderer.invoke('mcp-stdio', op, arg) });
