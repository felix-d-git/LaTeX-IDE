// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Einstellungen -> KI -> "Externe MCP-Server" (#126): Remote-HTTP-Server hinzufuegen, Werkzeugrechte, Config-Import.
// Tokens gehen nur zum Server und kommen nie zurueck (die API liefert nur Header-Namen).
// "Lokal (stdio)" erscheint nur in der Desktop-App (window.lideDesktop.mcp); Befehl/Env gehen nie an den Server.
import { t, tServer } from './i18n.js';

const csrf = () => {
  const m = document.cookie.match(/(?:^|; )csrfToken=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : '';
};
async function call(method, url, body) {
  const res = await fetch(url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-CSRF-Token': csrf() }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ? tServer(data.error) : t`Fehler ${res.status}`);
  return data;
}
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const stdio = () => window.lideDesktop && window.lideDesktop.mcp;
async function lcall(op, arg) {
  const r = await stdio()(op, arg);
  if (r && r.error) throw new Error(tServer(r.error));
  return r;
}
const PERM_LABELS = { ask: t('Immer fragen'), allow: t('Erlauben'), block: t('Blockieren') };

// Status kommt als deutscher Text vom Server bzw. von der Desktop-App.
const shownStatus = (status) => {
  if (status === 'neu') return t('neu');
  if (status === 'verbunden') return t('verbunden');
  return status.startsWith('Fehler: ') ? t`Fehler: ${tServer(status.slice(8))}` : tServer(status);
};
const summary = (s, kind) =>
  [s.name, ...kind, shownStatus(s.status), s.tools.length === 1 ? t('1 Werkzeug') : t`${s.tools.length} Werkzeuge`].join(' – ') + (s.enabled ? '' : ' ' + t('(aus)'));

export function renderMcpClientSection() {
  const wrap = el('div');
  const msg = el('p', 'settings-note');
  const listBox = el('div');
  const say = (text) => (msg.textContent = text);

  const input = (placeholder, type = 'text') => Object.assign(el('input'), { type, placeholder, autocomplete: 'off' });
  const btn = (text, fn) => {
    const b = el('button', 'btn-secondary', text);
    b.type = 'button';
    b.addEventListener('click', () => fn().catch((e) => say(e.message)));
    return b;
  };

  async function load() {
    const { servers } = await call('GET', '/api/mcp-client/servers');
    const local = stdio() ? (await lcall('list')).servers : [];
    listBox.replaceChildren(...servers.map(serverCard), ...local.map(localCard));
    if (!servers.length && !local.length) listBox.appendChild(el('p', 'settings-note', t('Noch keine externen Server.')));
  }

  // Rechte pro Werkzeug; patch(perms) speichert (Server oder lokal).
  function toolRows(box, s, patch) {
    for (const tool of s.tools) {
      const row = el('div', 'settings-field');
      row.style.cssText = 'flex-direction:row;align-items:center;gap:8px';
      const sel = el('select');
      for (const [v, l] of Object.entries(PERM_LABELS)) sel.append(Object.assign(el('option'), { value: v, textContent: l, selected: v === tool.perm }));
      sel.addEventListener('change', () => patch({ perms: { [tool.name]: sel.value } }).catch((e) => say(e.message)));
      const label = el('span', '', `${s.ns}__${tool.name}`);
      label.title = tool.description;
      row.append(sel, label);
      box.appendChild(row);
    }
  }

  function localCard(s) {
    const box = el('details', 'ai-tool');
    box.appendChild(el('summary', '', summary(s, [t('Lokal (stdio)')])));
    box.appendChild(el('div', 'settings-note', `${s.command} ${s.args.join(' ')}${s.envNames.length ? ' · Env: ' + s.envNames.join(', ') : ''}`));
    const on = Object.assign(el('input'), { type: 'checkbox', checked: s.enabled });
    on.addEventListener('change', () => lcall('patch', { id: s.id, enabled: on.checked }).then(load).catch((e) => say(e.message)));
    const onRow = el('label', 'settings-field settings-field-checkbox');
    onRow.append(on, el('span', '', t('Aktiv')));
    box.appendChild(onRow);
    toolRows(box, s, (p) => lcall('patch', { id: s.id, ...p }));
    box.append(
      btn(t('Neu starten + Werkzeuge laden'), async () => (await lcall('reload', s.id), load())),
      btn(t('Entfernen'), async () => (await lcall('remove', s.id), load()))
    );
    return box;
  }

  function serverCard(s) {
    const box = el('details', 'ai-tool');
    box.appendChild(el('summary', '', summary(s, [])));
    box.appendChild(el('div', 'settings-note', `${s.url}${s.headerNames.length ? ' · ' + t`gesetzt: ${s.headerNames.join(', ')}` : ''}`));
    const on = Object.assign(el('input'), { type: 'checkbox', checked: s.enabled });
    on.addEventListener('change', () => call('PATCH', `/api/mcp-client/servers/${s.id}`, { enabled: on.checked }).then(load).catch((e) => say(e.message)));
    const onRow = el('label', 'settings-field settings-field-checkbox');
    onRow.append(on, el('span', '', t('Aktiv')));
    box.appendChild(onRow);
    toolRows(box, s, (p) => call('PATCH', `/api/mcp-client/servers/${s.id}`, p));
    if (s.oauth) {
      box.appendChild(btn(s.oauth === 'angemeldet' ? t('OAuth: neu anmelden') : t('OAuth: anmelden'), async () => {
        const { url } = await call('POST', `/api/mcp-client/servers/${s.id}/oauth`);
        window.open(url, '_blank', 'noopener');
        say(t('Anmeldung im neuen Fenster abschließen, dann „Werkzeuge neu laden“.'));
      }));
    }
    box.append(
      btn(t('Werkzeuge neu laden'), async () => (await call('POST', `/api/mcp-client/servers/${s.id}/refresh`), load())),
      btn(t('Entfernen'), async () => (await call('DELETE', `/api/mcp-client/servers/${s.id}`), load()))
    );
    return box;
  }

  wrap.appendChild(el('h3', '', t('Externe MCP-Server')));
  wrap.appendChild(el('p', 'settings-note', t('Remote-Server per Streamable HTTP (z. B. Zotero, arXiv, eigene). Ihre Werkzeuge stehen dem KI-Assistenten zur Verfügung; Standard pro Werkzeug: „Immer fragen“. Die Verbindung läuft über den Server der IDE (nur öffentliche Adressen), Token werden dort gespeichert und nie wieder angezeigt. Antworten externer Server gelten als Fremddaten.')));
  wrap.appendChild(listBox);

  const name = input(t('Name (z. B. arxiv)'));
  const url = input('https://…/mcp', 'url');
  const token = input(t('Bearer-Token (optional)'), 'password');
  const oauth = Object.assign(el('input'), { type: 'checkbox' });
  const oauthRow = el('label', 'settings-field settings-field-checkbox');
  oauthRow.append(oauth, el('span', '', t('Stattdessen per OAuth anmelden (MCP-Standard)')));
  wrap.append(name, url, token, oauthRow, btn(t('Server hinzufügen'), async () => {
    say(t('Verbinde …'));
    const { server } = await call('POST', '/api/mcp-client/servers', { name: name.value.trim(), url: url.value.trim(), token: token.value.trim(), oauth: oauth.checked });
    name.value = url.value = token.value = '';
    say(`${server.name}: ${shownStatus(server.status)}`);
    await load();
  }));

  if (stdio()) {
    wrap.appendChild(el('p', 'settings-note', t('Lokal (stdio): ein Programm auf diesem Rechner als MCP-Server starten. Befehl, Argumente und Umgebungsvariablen bleiben auf diesem Gerät (Werte verschlüsselt, wenn das System es anbietet) und gehen nie an einen Server. Vor dem Hinzufügen zeigt ein Dialog den Befehl im Klartext.')));
    const lname = input(t('Name (z. B. dateien)'));
    const lcmd = input(t('Befehl (z. B. npx)'));
    const largs = Object.assign(el('textarea'), { rows: 3, placeholder: t('Argumente, eine pro Zeile') });
    const lenv = Object.assign(el('textarea'), { rows: 2, placeholder: t('Umgebungsvariablen, eine pro Zeile: NAME=Wert') });
    wrap.append(lname, lcmd, largs, lenv, btn(t('Lokalen Server hinzufügen'), async () => {
      const env = Object.fromEntries(lenv.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => [l.slice(0, Math.max(l.indexOf('='), 0)), l.slice(l.indexOf('=') + 1)]));
      say(t('Starte …'));
      const r = await lcall('add', { name: lname.value.trim(), command: lcmd.value.trim(), args: largs.value.split('\n').filter((l) => l !== ''), env });
      lname.value = lcmd.value = largs.value = lenv.value = '';
      say(`${r.name}: ${shownStatus(r.status)}`);
      await load();
    }));
  }

  const cfg = Object.assign(el('textarea'), { rows: 4, placeholder: t('claude_desktop_config.json einfügen (Befehl-Einträge nur in der Desktop-App)') });
  const file = Object.assign(el('input'), { type: 'file', accept: '.json,application/json' });
  file.addEventListener('change', async () => {
    if (file.files[0]) cfg.value = await file.files[0].text();
  });
  wrap.append(cfg, file, btn(t('Config importieren'), async () => {
    const r = await call('POST', '/api/mcp-client/import', { config: cfg.value });
    let noStdio = '';
    if (stdio()) { // lokale Einträge (Befehl) übernimmt die Desktop-App; der Server meldet sie nur als übersprungen
      const l = await lcall('importConfig', cfg.value);
      r.added.push(...l.added);
      r.skipped = r.skipped.filter((x) => !l.added.some((a) => a.name === x.name)).concat(l.skipped);
    } else if (r.skipped.some((x) => /stdio/.test(x.reason))) noStdio = ' ' + t('(im Browser nicht möglich)');
    const skipped = r.skipped.map((s) => `${s.name} (${tServer(s.reason)}${noStdio})`).join(', ');
    say(t`${r.added.length} übernommen (alle Werkzeuge „Immer fragen“)` + (skipped ? '; ' + t`übersprungen: ${skipped}` : '') + '.');
    cfg.value = '';
    await load();
  }));
  wrap.appendChild(msg);
  load().catch((e) => say(e.message));
  return wrap;
}
