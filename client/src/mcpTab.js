// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { publicOrigin, authApi, getProjectId } from './api.js';
import { copyText } from './clipboard.js';
import { askConfirm, showMessage } from './dialogs.js';
import { t, locale } from './i18n.js';

// Settings tab "MCP": tokens for external AI tools (Claude, Codex, Cursor) with single rights per project.
const DOCS_URL = 'https://github.com/felix-d-git/LaTeX-IDE/blob/master/docs/MCP.md';
const PERMS = [
  ['read', t('Lesen')],
  ['comment', t('Kommentieren/Vorschlagen')],
  ['edit', t('Dateien bearbeiten')],
  ['create', t('Hochladen/Anlegen')],
  ['delete', t('Löschen')],
  ['move', t('Umbenennen/Verschieben')],
  ['compile', t('Kompilieren (dauert lange, belastet den Server stark)')],
];

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const note = (text) => el('p', 'settings-inert-note', text);
const formatDate = (iso) => new Date(iso).toLocaleString(locale);

function copyField(value, label = t('Kopieren'), multiline = false) {
  const row = el('div', 'mcp-copy');
  const input = el(multiline ? 'textarea' : 'input', 'settings-pw-input');
  input.readOnly = true;
  input.value = value;
  if (multiline) input.rows = 7;
  const btn = el('button', null, label);
  btn.addEventListener('click', async () => {
    if (await copyText(input.value)) btn.textContent = t('Kopiert');
    else {
      input.select();
      btn.textContent = t('Markiert – Strg+C drücken');
    }
    setTimeout(() => (btn.textContent = label), 1500);
  });
  row.append(input, btn);
  return row;
}

// Prompt the user pastes into Claude Code / Codex so the agent sets up the connector itself.
function setupPrompt(token) {
  const url = `${publicOrigin()}/mcp`;
  return `Richte den MCP-Server meines LaTeX-IDE-Servers als Connector ein (Streamable HTTP, Authentifizierung per Bearer-Token).

URL: ${url}
Header: Authorization: Bearer ${token}

Claude Code: führe aus
claude mcp add --transport http latex ${url} --header "Authorization: Bearer ${token}"

Codex: trage in ~/.codex/config.toml ein
[mcp_servers.latex]
url = "${url}"
http_headers = { Authorization = "Bearer ${token}" }

Danach: Sitzung neu starten und mit dem Werkzeug list_projects prüfen, ob die Verbindung steht. Beachte: compile ist teuer und läuft asynchron (Fortschritt mit compile_status), nur selten kompilieren.`;
}

// Rights editor: all projects with one set, or selected projects with their own. get() -> { perms, projects }.
function scopeEditor(initial, projectList) {
  const wrap = el('div', 'mcp-scope');
  const mode = el('select');
  for (const [v, label] of [['all', t('Alle Projekte')], ['sel', t('Ausgewählte Projekte')]]) mode.appendChild(Object.assign(el('option', null, label), { value: v }));
  mode.value = initial.id && !initial.projects ? 'all' : 'sel'; // neuer Token: ausgewählte Projekte; bestehende "alle" bleiben
  const body = el('div');
  const boxes = (state) => {
    const row = el('span', 'mcp-perms');
    for (const [p, label] of PERMS) {
      const l = el('label', 'mcp-perm');
      const c = el('input');
      c.type = 'checkbox';
      c.checked = state.has(p);
      c.addEventListener('change', () => (c.checked ? state.add(p) : state.delete(p)));
      l.append(c, document.createTextNode(' ' + label));
      row.appendChild(l);
    }
    return row;
  };
  const allPerms = new Set(initial.perms || []);
  let preselect = !initial.id && !initial.projects; // einmalig: aktuelles Projekt vorauswählen
  const selPerms = new Map(); // project id -> Set (only checked projects)
  for (const [id, l] of Object.entries(initial.projects || {})) selPerms.set(id, new Set(l));
  function draw() {
    body.innerHTML = '';
    if (mode.value === 'all') return body.appendChild(boxes(allPerms));
    // Tokens may still list projects that are gone or no longer reachable: keep them visible by id.
    const rows = [...projectList, ...[...selPerms.keys()].filter((id) => !projectList.some((p) => p.id === id)).map((id) => ({ id, name: id }))];
    if (!rows.length) body.appendChild(note(t('Keine Projekte vorhanden.')));
    for (const p of rows) {
      const row = el('div', 'mcp-project');
      const on = el('input');
      on.type = 'checkbox';
      on.checked = selPerms.has(p.id);
      const perms = on.checked ? selPerms.get(p.id) : new Set(['read']);
      if (preselect && p.id === getProjectId()) { // neuer Token: aktuelles Projekt vorausgewählt
        selPerms.set(p.id, perms);
        on.checked = true;
      }
      const detail = boxes(perms);
      detail.classList.toggle('hidden', !on.checked);
      on.addEventListener('change', () => {
        if (on.checked) selPerms.set(p.id, perms);
        else selPerms.delete(p.id);
        detail.classList.toggle('hidden', !on.checked);
      });
      const title = el('label', 'mcp-project-name');
      title.append(on, document.createTextNode(' ' + p.name + (p.shared ? ' ' + t('(geteilt)') : '')));
      row.append(title, detail);
      body.appendChild(row);
    }
    preselect = false;
  }
  mode.addEventListener('change', draw);
  draw();
  wrap.append(mode, body);
  wrap.get = () => (mode.value === 'all' ? { perms: [...allPerms], projects: null } : { perms: [], projects: Object.fromEntries([...selPerms].map(([id, s]) => [id, [...s]])) });
  return wrap;
}

export function renderMcpTab() {
  const wrap = el('div', 'mcp-tab');
  const url = `${publicOrigin()}/mcp`;
  wrap.append(
    el('h4', null, t('KI-Zugriff (MCP)')),
    note(t('Mit einem Token greifen externe KI-Tools (Claude Code/Desktop, Codex, Cursor) mit ihrem eigenen Abo auf deine Projekte zu. Du legst pro Token fest, was erlaubt ist – pro Projekt einzeln. Alles bleibt auf deinen eigenen Zugriff begrenzt.')),
    el('h4', null, t('Endpunkt')),
    copyField(url, t('URL kopieren')),
    note(t('Verbindung: HTTP (Streamable HTTP), Methode POST, Header „Authorization: Bearer <token>“ – den Token legst du unten an.'))
  );
  const link = el('a', null, t('Dokumentation: Werkzeuge, Rechte, Compile-Hinweis ↗'));
  link.href = DOCS_URL;
  link.target = '_blank';
  link.rel = 'noopener';
  wrap.appendChild(el('p')).appendChild(link);

  const created = el('div');
  let createdId = null; // Token, dessen Klartext gerade unter „created“ steht
  const list = el('div');
  const name = el('input', 'settings-pw-input');
  name.placeholder = t('Name (z. B. Claude Code)');
  const addBtn = el('button', 'primary', t('Token erstellen'));
  const msg = note('');
  let projectList = [];
  let editor = scopeEditor({ perms: ['read'] }, projectList);
  const form = el('div');
  form.append(name, editor, addBtn, msg);
  wrap.append(el('h4', null, t('Neuer Token')), form, created, el('h4', null, t('Deine Tokens')), list);

  async function refresh() {
    list.innerHTML = '';
    try {
      const data = await authApi.listMcpTokens();
      const first = !projectList.length;
      projectList = data.projects;
      if (first) {
        editor.replaceWith((editor = scopeEditor({ perms: ['read'] }, projectList)));
      }
      if (!data.tokens.length) list.appendChild(note(t('Noch keine Tokens.')));
      for (const tok of data.tokens) {
        const box = el('div', 'mcp-token');
        const ed = scopeEditor(tok, projectList);
        const save = el('button', null, t('Rechte speichern'));
        const revoke = el('button', 'danger', t('Widerrufen'));
        const state = el('span', 'settings-inert-note');
        save.addEventListener('click', async () => {
          try {
            await authApi.updateMcpToken(tok.id, ed.get());
            state.textContent = ' ' + t('Gespeichert.');
          } catch (e) {
            state.textContent = ' ' + e.message;
          }
        });
        revoke.addEventListener('click', async () => {
          if (!(await askConfirm({ title: t('Token widerrufen'), text: t`Token „${tok.name}“ widerrufen? Verbundene Tools verlieren sofort den Zugriff.`, okText: t('Widerrufen'), danger: true }))) return;
          try {
            await authApi.revokeMcpToken(tok.id);
          } catch (e) {
            return showMessage({ title: t('Nicht widerrufen'), text: e.message });
          }
          if (tok.id === createdId) created.innerHTML = '';
          refresh();
        });
        const made = formatDate(tok.createdAt);
        const dates = tok.lastUsedAt ? t`erstellt ${made}, zuletzt benutzt ${formatDate(tok.lastUsedAt)}` : t`erstellt ${made}`;
        box.append(el('strong', null, tok.name), note(dates), ed, save, revoke, state);
        list.appendChild(box);
      }
    } catch (e) {
      list.appendChild(note(e.message));
    }
  }

  addBtn.addEventListener('click', async () => {
    msg.textContent = '';
    try {
      const { perms, projects } = editor.get();
      const { token, id } = await authApi.createMcpToken(name.value, perms, projects);
      createdId = id;
      name.value = '';
      created.innerHTML = '';
      created.append(
        el('strong', null, t('Token (jetzt kopieren, wird nicht erneut angezeigt):')),
        copyField(token, t('Token kopieren')),
        el('strong', null, t('Prompt für Claude Code / Codex (richtet den Connector selbst ein):')),
        copyField(setupPrompt(token), t('Prompt kopieren'), true)
      );
      refresh();
    } catch (e) {
      msg.textContent = e.message;
    }
  });

  wrap.append(
    el('h4', null, t('Prompt-Vorlage')),
    note(t('Ohne frischen Token: Platzhalter <TOKEN> durch einen Token ersetzen.')),
    copyField(setupPrompt('<TOKEN>'), t('Prompt kopieren'), true)
  );
  refresh();
  return wrap;
}
