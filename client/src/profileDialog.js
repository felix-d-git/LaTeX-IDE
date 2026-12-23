// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
﻿import { adminApi, authApi } from './api.js';
import { copyText } from './clipboard.js';
import { createPasswordForm } from './passwordForm.js';
import { askConfirm, showMessage } from './dialogs.js';

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const note = (text) => el('p', 'settings-inert-note', text);
const formatDate = (iso) => new Date(iso).toLocaleString('de-DE');
const badge = (text, kind) => el('span', 'admin-badge' + (kind ? ' ' + kind : ''), text);
const fail = (title, e) => showMessage({ title, text: e.message });

const LIMIT_LABELS = {
  userQuotaMb: 'Speicherkontingent pro Konto (MB, Admins ausgenommen)',
  zipLimitMb: 'Max. Größe eines Zip-Uploads (MB)',
  freeReserveMb: 'Freie-Speicher-Reserve des Servers (MB; darunter werden Schreib- und Compile-Vorgänge abgelehnt)',
  commentMaxChars: 'Kommentar: max. Zeichen',
  labelMaxChars: 'Verlauf-Bezeichnung: max. Zeichen',
  maxLabeledEntries: 'Verlauf: max. geschützte Einträge (benannt/Wiederherstellung) pro Projekt',
};

// Server meldet „<Feldname>: …“ – angezeigt wird die Feldbeschriftung (#271).
export const limitError = (msg) => msg.replace(/^(\w+):/, (m, k) => (Object.hasOwn(LIMIT_LABELS, k) ? `${LIMIT_LABELS[k]}:` : m));

// Fehler der Release-Abfrage (GitHub) verständlich machen (#271).
export function releaseError(msg) {
  const status = (/GitHub HTTP (\d{3})/.exec(msg) || [])[1];
  if (status === '403' || status === '429') return 'GitHub lässt gerade keine weiteren Abfragen zu (Abfragelimit). Bitte später erneut versuchen.';
  if (status === '404') return 'Zu dieser Server-Version gibt es auf GitHub kein Release.';
  if (status) return 'GitHub meldet gerade einen Fehler. Bitte später erneut versuchen.';
  if (/fetch failed|timeout|aborted/i.test(msg)) return 'Keine Verbindung zu GitHub. Bitte später erneut versuchen.';
  return msg;
}

// Account things (logout, password, desktop apps, delete account) -
// separate from the editor settings, reachable from the rail and the dashboard.
export function setupProfileDialog({ currentUser, onLogout, onShowAdmin }) {
  const modal = document.getElementById('profile-dialog');
  const body = document.getElementById('profile-body');

  const pw = (placeholder, autocomplete) => {
    const i = el('input', 'settings-pw-input');
    i.type = 'password';
    i.placeholder = placeholder;
    i.autocomplete = autocomplete;
    return i;
  };

  function renderPasswordSection() {
    const box = el('div');
    const form = createPasswordForm({
      inputClass: 'settings-pw-input',
      noteClass: 'settings-inert-note',
      onChanged: (msg) => (msg.textContent = 'Passwort geändert. Alle anderen Sitzungen wurden abgemeldet.'),
    });
    box.append(el('h4', null, 'Passwort ändern'), ...form.nodes);
    return box;
  }

  // Desktop-app logins (API tokens). Revoking logs that app out immediately.
  function renderDesktopSection() {
    const box = el('div');
    const list = el('div');
    box.append(el('h4', null, 'Verbundene Desktop-Apps'), list);
    async function refresh() {
      list.innerHTML = '';
      try {
        const { tokens } = await authApi.listDesktopTokens();
        if (!tokens.length) return list.appendChild(note('Keine Desktop-App verbunden.'));
        for (const t of tokens) {
          const row = el('div', 'invite-row');
          const status = el('span', 'invite-status', `${t.label} – verbunden ${formatDate(t.createdAt)}${t.lastUsedAt ? `, zuletzt aktiv ${formatDate(t.lastUsedAt)}` : ''}`);
          const revoke = el('button', 'danger', 'Trennen');
          revoke.addEventListener('click', async () => {
            await authApi.revokeDesktopToken(t.id);
            refresh();
          });
          row.append(status, revoke);
          list.appendChild(row);
        }
      } catch (e) {
        list.appendChild(note(e.message));
      }
    }
    refresh();
    return box;
  }

  // Installers from this server's release, with this server's address built in.
  function renderDownloadSection() {
    const box = el('div');
    const list = el('div');
    // Gleiche Version wie dieser Server, also gilt sein Quellcode-Link auch für die Installer.
    const link = (text, href) => Object.assign(el('a', null, text), { href, target: '_blank', rel: 'noopener' });
    const legal = note('Freie Software (AGPL-3.0-only) · ');
    legal.append(link('Quellcode', '/source'), ' · ', link('Lizenzen', '/licenses'));
    box.append(el('h4', null, 'Desktop-App herunterladen'), list, legal);
    authApi.desktopRelease().then(
      (rel) => {
        const links = [['windows', 'Windows'], ['macos', 'macOS']].filter(([os]) => rel[os]);
        if (!links.length) return list.appendChild(note(rel.error ? releaseError(rel.error) : `Für Version ${rel.version} ist noch kein Installationspaket verfügbar.`));
        list.appendChild(note(`Version ${rel.version}, mit der Adresse dieses Servers. Der erste Download kann etwas dauern.`));
        for (const [os, label] of links) {
          const btn = el('button', 'primary', `${label} herunterladen`);
          btn.addEventListener('click', () => (location.href = `/api/desktop/download/${os}`));
          list.appendChild(btn);
        }
      },
      (e) => list.appendChild(note(e.message))
    );
    return box;
  }

  // Deletes the account plus every project in the user's own folder (server side).
  function renderDeleteSection() {
    const box = el('div');
    box.appendChild(el('h4', null, 'Konto löschen'));
    if (currentUser.isAdmin) {
      box.appendChild(note('Das Admin-Konto kann nicht gelöscht werden (es besitzt die Hauptprojekte).'));
      return box;
    }
    const password = pw('Passwort zur Bestätigung', 'current-password');
    const msg = note('');
    const btn = el('button', 'danger', 'Konto und alle eigenen Projekte endgültig löschen');
    btn.addEventListener('click', async () => {
      msg.textContent = '';
      if (!(await askConfirm({ title: 'Konto löschen', text: 'Konto, alle eigenen Projekte und Dateien endgültig löschen? Das lässt sich nicht rückgängig machen.', okText: 'Endgültig löschen', danger: true }))) return;
      try {
        await authApi.deleteAccount(password.value);
        location.reload();
      } catch (e) {
        msg.textContent = e.message;
      }
    });
    box.append(note('Löscht dein Konto und alle Projekte, die dir gehören. Für dich freigegebene Projekte anderer bleiben erhalten.'), password, btn, msg);
    return box;
  }

  function render() {
    body.innerHTML = '';
    // 100 % lokal: kein Konto, also nichts zum Abmelden/Einladen/Löschen.
    if (currentUser.localMode) return body.append(el('p', null, 'Lokaler Modus: nur dieser Rechner, ohne Anmeldung.'));
    body.appendChild(el('p', null, `Angemeldet als ${currentUser.username} (${currentUser.email})${currentUser.isAdmin ? ' – Admin' : ''}.`));
    const logoutBtn = el('button', 'danger', 'Abmelden');
    logoutBtn.addEventListener('click', () => onLogout && onLogout());
    body.appendChild(logoutBtn);
    body.appendChild(renderPasswordSection());
    body.appendChild(renderDownloadSection());
    body.appendChild(renderDesktopSection());
    if (currentUser.isAdmin) {
      const adminBtn = el('button', null, 'Server-Verwaltung (Nutzer, Einladungen, Update) …');
      adminBtn.addEventListener('click', () => { hide(); onShowAdmin(); });
      body.append(el('h4', null, 'Verwaltung'), adminBtn);
    }
    body.appendChild(renderDeleteSection());
  }

  const show = () => {
    render();
    modal.classList.remove('hidden');
  };
  const hide = () => modal.classList.add('hidden');
  const isOpen = () => !modal.classList.contains('hidden');
  document.getElementById('btn-close-profile').addEventListener('click', hide);
  modal.querySelector('.modal-backdrop').addEventListener('click', hide);
  return { show, hide, isOpen };
}

// Admin-only central page: server version/update, accounts, invite links.
export function setupAdminDialog({ currentUser, onUpdateRequested }) {
  const modal = document.getElementById('admin-dialog');
  const body = document.getElementById('admin-body');
  const MODES = {
    off: 'aus – keine Prüfung',
    notify: 'nur Hinweis – Installation per scripts/server-update.sh auf dem Server',
    button: 'per Button – Cron auf dem Server führt die Anforderung innerhalb einer Minute aus',
    auto: 'automatisch – Cron installiert nachts (mit Backup)',
  };
  const STATES = { running: 'läuft', done: 'fertig', failed: 'fehlgeschlagen' };

  function renderUpdateSection() {
    const box = el('div');
    box.appendChild(el('h4', null, 'Server-Version'));
    const info = note('Lade …');
    box.appendChild(info);
    adminApi.updateStatus().then((u) => {
      info.remove();
      const ver = (x) => String(x || '').replace(/^v/, '');
      const latest = u.error ? `nicht abrufbar (${u.error})` : u.version ? `${u.version}${u.available ? ' – Update verfügbar' : ' – aktuell'}` : '–';
      const dl = el('dl', 'admin-facts');
      const win = u.installKind === 'windows';
      for (const [k, v] of [['Installiert', u.current], ['Neueste', latest], ['Update-Modus', win ? 'Windows-Installation – Update per neuem Setup' : `${u.mode}: ${MODES[u.mode] || ''}`]]) dl.append(el('dt', null, k), el('dd', null, v));
      if (win && u.setupUrl && u.available) {
        const dd = el('dd');
        dd.appendChild(Object.assign(el('a', null, 'LatexIDE-Setup.exe herunterladen'), { href: u.setupUrl, rel: 'noopener' }));
        dl.append(el('dt', null, 'Update'), dd);
      }
      if (u.url) {
        const a = Object.assign(el('a', null, 'Release-Notizen'), { href: u.url, target: '_blank', rel: 'noopener' });
        const dd = el('dd');
        dd.appendChild(a);
        dl.append(el('dt'), dd);
      }
      const st = u.status;
      if (st) dl.append(el('dt', null, 'Letzter Lauf'), el('dd', null, `${STATES[st.state] || st.state}${st.to ? ` (${ver(st.from) || '?'} → ${ver(st.to)})` : ''}, ${formatDate(st.at)}`));
      box.appendChild(dl);
      if (st && st.log) {
        const log = el('details');
        log.append(el('summary', null, 'Protokoll des letzten Laufs'), el('pre', 'admin-log', st.log));
        box.appendChild(log);
      }
      // Changing the mode means changing the host cron line, so it stays in the server .env.
      if (!win) box.appendChild(note('Modus ändern: UPDATE_MODE in der .env des Servers setzen und die passende Cron-Zeile aus scripts/server-update.sh eintragen, dann Container neu starten.'));
      const busy = u.requested || (st && st.state === 'running');
      if (u.mode === 'button' && !win && u.available && !busy) {
        const btn = el('button', 'primary', `Jetzt auf ${u.version} aktualisieren`);
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try { await adminApi.requestUpdate(); } catch (e) { btn.disabled = false; return fail('Update nicht angefordert', e); }
          hide();
          onUpdateRequested();
        });
        box.appendChild(btn);
      } else if (busy) box.appendChild(note('Update läuft bzw. ist angefordert – Fortschritt im Banner oben.'));
    }).catch((e) => { info.textContent = e.message; });
    return box;
  }

  function renderUserSection() {
    const box = el('div');
    const list = el('div');
    list.id = 'admin-user-list';
    box.append(el('h4', null, 'Konten'), list);
    async function refresh() {
      const { users } = await adminApi.listUsers();
      list.innerHTML = '';
      list.className = 'admin-list';
      for (const u of users) {
        const row = el('div', 'admin-row');
        const name = el('strong', null, u.username);
        if (u.isAdmin) name.appendChild(badge('Admin', 'ok'));
        if (!u.verified) name.appendChild(badge('E-Mail unbestätigt', 'warn'));
        const main = el('div', 'admin-row-main');
        main.append(name, el('span', 'admin-row-meta', `${u.email} · seit ${formatDate(u.createdAt)}`));
        row.appendChild(main);
        if (!u.verified) {
          const ver = el('button', null, 'E-Mail bestätigen');
          ver.addEventListener('click', async () => {
            try { await adminApi.verifyUser(u.id); } catch (e) { return fail('Nicht bestätigt', e); }
            refresh();
          });
          row.appendChild(ver);
        }
        if (!u.isAdmin) {
          const del = el('button', 'danger', 'Löschen');
          del.addEventListener('click', async () => {
            if (!(await askConfirm({ title: 'Konto löschen', text: `Konto ${u.username} (${u.email}) mit allen eigenen Projekten endgültig löschen? Das lässt sich nicht rückgängig machen.`, okText: 'Löschen', danger: true }))) return;
            try { await adminApi.deleteUser(u.id); } catch (e) { return fail('Konto nicht gelöscht', e); }
            refresh();
          });
          row.appendChild(del);
        }
        list.appendChild(row);
      }
    }
    refresh().catch((e) => list.appendChild(note(e.message)));
    return box;
  }

  function renderMailSection() {
    const box = el('div');
    const status = note('');
    const form = el('div', 'admin-form');
    box.append(el('h4', null, 'SMTP-Server'), status, form);
    const field = (label, type = 'text', cls = '') => {
      const i = el('input');
      i.type = type;
      const l = el('label', `settings-field${type === 'checkbox' ? ' settings-field-checkbox' : ''} ${cls}`);
      if (type === 'checkbox') l.append(i, label);
      else l.append(label, i);
      form.appendChild(l);
      return i;
    };
    const host = field('Server (Host)');
    const port = field('Port', 'number');
    const user = field('Benutzer');
    const pass = field('Passwort', 'password');
    const from = field('Absender', 'text', 'wide');
    const secure = field('SSL/TLS von Anfang an (Port 465; sonst setzt Port 587 STARTTLS voraus)', 'checkbox', 'wide');
    const mode = el('select');
    for (const [v, t] of [['mail', 'per Mail (Bestätigungslink)'], ['admin', 'Admin bestätigt manuell'], ['auto', 'automatisch bei Einladung']]) {
      const o = el('option', null, t);
      o.value = v;
      mode.appendChild(o);
    }
    const ml = el('label', 'settings-field');
    ml.append('Bestätigung neuer Konten', mode);
    const saveBtn = el('button', 'primary', 'Speichern');
    const testBtn = el('button', null, 'Testmail an mich senden');
    const actions = el('div', 'admin-actions');
    actions.append(saveBtn, testBtn);
    box.append(el('h4', null, 'Kontobestätigung'), ml, actions);
    let loaded = null;
    // Stored password is only reused for the same host/port/user (#169).
    const needsPass = () => !!(loaded && loaded.smtp.passwordSet && host.value.trim() && (host.value.trim() !== loaded.smtp.host || (Number(port.value) || 587) !== (Number(loaded.smtp.port) || 587) || user.value.trim() !== loaded.smtp.user));
    const syncPass = () => { pass.required = needsPass(); };
    for (const i of [host, port, user]) i.addEventListener('input', syncPass);
    const apply = (st) => {
      loaded = st;
      host.value = st.smtp.host; port.value = st.smtp.port; secure.checked = st.smtp.secure;
      user.value = st.smtp.user; from.value = st.smtp.from; pass.value = '';
      pass.placeholder = st.smtp.passwordSet ? '(gesetzt – leer lassen zum Beibehalten; bei neuem Host/Port/Benutzer Pflicht)' : '';
      syncPass();
      mode.value = st.verifyMode;
      mode.querySelector('option[value="mail"]').disabled = !st.smtpConfigured;
      status.textContent = { ui: 'SMTP aus diesen Einstellungen.', env: 'SMTP aus der Server-.env (Host leeren/ausfüllen überschreibt).', none: 'Kein SMTP – Mails landen nur im mail-outbox.log; „per Mail“ nicht wählbar.' }[st.smtp.source];
    };
    saveBtn.addEventListener('click', async () => {
      try {
        const smtp = { host: host.value, port: port.value, secure: secure.checked, user: user.value, from: from.value };
        if (pass.value) smtp.pass = pass.value;
        else if (needsPass()) return showMessage({ title: 'SMTP-Passwort fehlt', text: 'Host, Port oder Benutzer geändert: Bitte das SMTP-Passwort neu eingeben.' });
        apply(await adminApi.saveMail({ smtp, verifyMode: mode.value }));
        showMessage({ title: 'Gespeichert' });
      } catch (e) { fail('Nicht gespeichert', e); }
    });
    testBtn.addEventListener('click', async () => {
      try { showMessage({ title: 'Testmail', text: `Testmail gesendet an ${(await adminApi.testMail()).to}.` }); } catch (e) { fail('Testmail fehlgeschlagen', e); }
    });
    adminApi.getMail().then(apply).catch((e) => { status.textContent = e.message; });
    return box;
  }

  function renderLimitsSection() {
    const box = el('div');
    const form = el('div', 'admin-form');
    box.append(el('h4', null, 'Limits'), note('Werte wirken sofort ohne Neustart. Vorgabe = Wert aus der Server-.env bzw. eingebauter Standard.'), form);
    const inputs = {};
    for (const [key, text] of Object.entries(LIMIT_LABELS)) {
      const i = el('input');
      i.type = 'number';
      i.min = '1';
      i.step = '1';
      inputs[key] = i;
      const l = el('label', 'settings-field wide');
      l.append(text, i);
      form.appendChild(l);
    }
    const saveBtn = el('button', 'primary', 'Speichern');
    const actions = el('div', 'admin-actions');
    actions.appendChild(saveBtn);
    box.appendChild(actions);
    const apply = ({ limits }) => {
      for (const [k, i] of Object.entries(inputs)) { i.value = limits[k].value; i.max = limits[k].max; i.title = `Vorgabe: ${limits[k].default}`; }
    };
    saveBtn.addEventListener('click', async () => {
      try {
        const body = {};
        for (const [k, i] of Object.entries(inputs)) body[k] = i.value;
        apply(await adminApi.saveLimits(body));
        showMessage({ title: 'Gespeichert' });
      } catch (e) { showMessage({ title: 'Limits nicht gespeichert', text: limitError(e.message) }); }
    });
    adminApi.getLimits().then(apply).catch((e) => box.appendChild(note(e.message)));
    return box;
  }

  function renderSecuritySection() {
    const box = el('div');
    const filter = el('select');
    const list = el('div', 'admin-list');
    box.append(el('h4', null, 'Sicherheitsereignisse'), note('Letzte 200 Einträge des Audit-Logs (audit.log im Datenordner). Es enthält keine Passwörter oder Tokens.'), filter, list);
    let known = new Set(['']);
    const load = () => adminApi.getAudit(filter.value).then(({ entries }) => {
      for (const e of entries) known.add(e.event);
      if (filter.options.length !== known.size) {
        const cur = filter.value;
        filter.innerHTML = '';
        for (const ev of known) filter.appendChild(Object.assign(el('option', null, ev || 'Alle Ereignisse'), { value: ev }));
        filter.value = cur;
      }
      list.innerHTML = '';
      if (!entries.length) return list.appendChild(note('Keine Einträge.'));
      for (const e of entries) {
        const row = el('div', 'admin-row');
        const main = el('div', 'admin-row-main');
        main.append(el('strong', null, e.event), el('span', 'admin-row-meta', [formatDate(e.t), e.ip, e.user && `Nutzer ${e.userName || e.user}`, e.login, e.tool, e.path].filter(Boolean).join(' · ')));
        row.appendChild(main);
        list.appendChild(row);
      }
    }).catch((err) => { list.textContent = err.message; });
    filter.addEventListener('change', load);
    load();
    return box;
  }

  function renderInviteSection() {
    const box = el('div');
    const createBtn = el('button', 'primary', '+ Neue Einladung erstellen');
    const list = el('div', 'admin-list');
    const empty = note('Noch keine Einladungen erstellt.');
    // Neuer Link bleibt sichtbar und markierbar, auch wenn das Kopieren nicht geht.
    const link = Object.assign(el('input'), { type: 'text', readOnly: true });
    link.setAttribute('aria-label', 'Neuer Einladungslink');
    link.style.cssText = 'flex:1;min-width:0';
    link.addEventListener('focus', () => link.select());
    const copyBtn = Object.assign(el('button', 'btn-secondary', 'Kopieren'), { type: 'button' });
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(link.value);
      copyBtn.textContent = ok ? 'Kopiert' : 'Markiert – Strg+C drücken';
      if (!ok) link.focus();
    });
    const linkRow = el('div', 'admin-row hidden');
    linkRow.append(link, copyBtn);
    box.append(
      el('h4', null, 'Einladungen'),
      note('Ein Link ist 7 Tage gültig und einmal verwendbar. Er wird nicht automatisch versendet – selbst an die Person schicken (Mail, Messenger …).'),
      createBtn,
      linkRow,
      list
    );
    async function refresh() {
      const { invites, baseUrl } = await adminApi.listInvites();
      list.innerHTML = '';
      empty.remove();
      if (!invites.length) return box.appendChild(empty);
      for (const invite of invites) {
        const row = el('div', 'admin-row');
        const [label, kind, meta] = invite.usedByEmail
          ? ['Verwendet', 'ok', `von ${invite.usedByEmail} am ${formatDate(invite.usedAt || invite.createdAt)}`]
          : invite.expired
            ? ['Abgelaufen', '', `erstellt ${formatDate(invite.createdAt)}`]
            : ['Offen', 'warn', `gültig bis ${formatDate(invite.expiresAt)}`];
        const main = el('div', 'admin-row-main');
        const title = el('strong', null, 'Einladung');
        title.appendChild(badge(label, kind));
        main.append(title, el('span', 'admin-row-meta', meta));
        row.appendChild(main);
        if (!invite.usedByEmail && !invite.expired) {
          const revokeBtn = el('button', 'danger', 'Widerrufen');
          revokeBtn.addEventListener('click', async () => {
            await adminApi.revokeInvite(invite.id);
            refresh();
          });
          row.append(revokeBtn);
        }
        list.appendChild(row);
      }
    }
    createBtn.addEventListener('click', async () => {
      try {
        const { token, url: serverUrl } = await adminApi.createInvite();
        link.value = serverUrl || `${location.origin}/?invite=${token}`; // #151: server without PUBLIC_URL
        linkRow.classList.remove('hidden');
        copyBtn.textContent = 'Kopieren';
        link.focus();
        await refresh();
      } catch (e) {
        fail('Einladung nicht erstellt', e);
      }
    });
    refresh();
    return box;
  }

  const TABS = {
    update: () => [renderUpdateSection()],
    users: () => [renderUserSection(), renderInviteSection()],
    mail: () => [renderMailSection()],
    limits: () => [renderLimitsSection()],
    security: () => [renderSecuritySection()],
  };
  const tabsBar = document.getElementById('admin-tabs');
  let activeTab = 'update';
  function render() {
    for (const b of tabsBar.querySelectorAll('[data-admin-tab]')) b.classList.toggle('active', b.dataset.adminTab === activeTab);
    body.innerHTML = '';
    body.append(...TABS[activeTab]());
  }
  tabsBar.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-admin-tab]');
    if (!btn) return;
    activeTab = btn.dataset.adminTab;
    render();
  });

  const show = () => {
    if (!currentUser.isAdmin || currentUser.localMode) return;
    render();
    modal.classList.remove('hidden');
  };
  const hide = () => modal.classList.add('hidden');
  document.getElementById('btn-close-admin').addEventListener('click', hide);
  modal.querySelector('.modal-backdrop').addEventListener('click', hide);
  const dashBtn = document.getElementById('btn-dash-admin');
  dashBtn.classList.toggle('hidden', !currentUser.isAdmin || !!currentUser.localMode);
  dashBtn.addEventListener('click', show);
  return { show, hide };
}
