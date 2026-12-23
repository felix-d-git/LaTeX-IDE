// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
﻿import { adminApi, authApi } from './api.js';
import { copyText } from './clipboard.js';
import { createPasswordForm } from './passwordForm.js';
import { askConfirm, showMessage } from './dialogs.js';
import { t, tServer, locale } from './i18n.js';

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const note = (text) => el('p', 'settings-inert-note', text);
const formatDate = (iso) => new Date(iso).toLocaleString(locale);
const badge = (text, kind) => el('span', 'admin-badge' + (kind ? ' ' + kind : ''), text);
const fail = (title, e) => showMessage({ title, text: e.message });

const LIMIT_LABELS = {
  userQuotaMb: t('Speicherkontingent pro Konto (MB, Admins ausgenommen)'),
  zipLimitMb: t('Max. Größe eines Zip-Uploads (MB)'),
  freeReserveMb: t('Freie-Speicher-Reserve des Servers (MB; darunter werden Schreib- und Compile-Vorgänge abgelehnt)'),
  commentMaxChars: t('Kommentar: max. Zeichen'),
  labelMaxChars: t('Verlauf-Bezeichnung: max. Zeichen'),
  maxLabeledEntries: t('Verlauf: max. geschützte Einträge (benannt/Wiederherstellung) pro Projekt'),
};

// Server meldet „<Feldname>: …“ – angezeigt wird die Feldbeschriftung (#271).
// msg = unübersetzter Servertext; erst den Feldnamen erkennen, dann übersetzen.
export const limitError = (msg) => {
  const key = (/^(\w+):/.exec(msg) || [])[1];
  return Object.hasOwn(LIMIT_LABELS, key) ? `${LIMIT_LABELS[key]}:${tServer(msg).replace(/^\w+:/, '')}` : tServer(msg);
};

// Fehler der Release-Abfrage (GitHub) verständlich machen (#271).
export function releaseError(msg) {
  const status = (/GitHub HTTP (\d{3})/.exec(msg) || [])[1];
  if (status === '403' || status === '429') return t('GitHub lässt gerade keine weiteren Abfragen zu (Abfragelimit). Bitte später erneut versuchen.');
  if (status === '404') return t('Zu dieser Server-Version gibt es auf GitHub kein Release.');
  if (status) return t('GitHub meldet gerade einen Fehler. Bitte später erneut versuchen.');
  if (/fetch failed|timeout|aborted/i.test(msg)) return t('Keine Verbindung zu GitHub. Bitte später erneut versuchen.');
  return tServer(msg);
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
      onChanged: (msg) => (msg.textContent = t('Passwort geändert. Alle anderen Sitzungen wurden abgemeldet.')),
    });
    box.append(el('h4', null, t('Passwort ändern')), ...form.nodes);
    return box;
  }

  // Desktop-app logins (API tokens). Revoking logs that app out immediately.
  function renderDesktopSection() {
    const box = el('div');
    const list = el('div');
    box.append(el('h4', null, t('Verbundene Desktop-Apps')), list);
    async function refresh() {
      list.innerHTML = '';
      try {
        const { tokens } = await authApi.listDesktopTokens();
        if (!tokens.length) return list.appendChild(note(t('Keine Desktop-App verbunden.')));
        for (const tk of tokens) {
          const row = el('div', 'invite-row');
          const status = el('span', 'invite-status', tk.lastUsedAt ? t`${tk.label} – verbunden ${formatDate(tk.createdAt)}, zuletzt aktiv ${formatDate(tk.lastUsedAt)}` : t`${tk.label} – verbunden ${formatDate(tk.createdAt)}`);
          const revoke = el('button', 'danger', t('Trennen'));
          revoke.addEventListener('click', async () => {
            await authApi.revokeDesktopToken(tk.id);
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
    const legal = note(t('Freie Software (AGPL-3.0-only) · '));
    legal.append(link(t('Quellcode'), '/source'), ' · ', link(t('Lizenzen'), '/licenses'));
    box.append(el('h4', null, t('Desktop-App herunterladen')), list, legal);
    authApi.desktopRelease().then(
      (rel) => {
        const links = [['windows', 'Windows'], ['macos', 'macOS']].filter(([os]) => rel[os]);
        if (!links.length) return list.appendChild(note(rel.error ? releaseError(rel.error) : t`Für Version ${rel.version} ist noch kein Installationspaket verfügbar.`));
        list.appendChild(note(t`Version ${rel.version}, mit der Adresse dieses Servers. Der erste Download kann etwas dauern.`));
        for (const [os, label] of links) {
          const btn = el('button', 'primary', t`${label} herunterladen`);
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
    box.appendChild(el('h4', null, t('Konto löschen')));
    if (currentUser.isAdmin) {
      box.appendChild(note(t('Das Admin-Konto kann nicht gelöscht werden (es besitzt die Hauptprojekte).')));
      return box;
    }
    const password = pw(t('Passwort zur Bestätigung'), 'current-password');
    const msg = note('');
    const btn = el('button', 'danger', t('Konto und alle eigenen Projekte endgültig löschen'));
    btn.addEventListener('click', async () => {
      msg.textContent = '';
      if (!(await askConfirm({ title: t('Konto löschen'), text: t('Konto, alle eigenen Projekte und Dateien endgültig löschen? Das lässt sich nicht rückgängig machen.'), okText: t('Endgültig löschen'), danger: true }))) return;
      try {
        await authApi.deleteAccount(password.value);
        location.reload();
      } catch (e) {
        msg.textContent = e.message;
      }
    });
    box.append(note(t('Löscht dein Konto und alle Projekte, die dir gehören. Für dich freigegebene Projekte anderer bleiben erhalten.')), password, btn, msg);
    return box;
  }

  function render() {
    body.innerHTML = '';
    // 100 % lokal: kein Konto, also nichts zum Abmelden/Einladen/Löschen.
    if (currentUser.localMode) return body.append(el('p', null, t('Lokaler Modus: nur dieser Rechner, ohne Anmeldung.')));
    body.appendChild(el('p', null, currentUser.isAdmin ? t`Angemeldet als ${currentUser.username} (${currentUser.email}) – Admin.` : t`Angemeldet als ${currentUser.username} (${currentUser.email}).`));
    const logoutBtn = el('button', 'danger', t('Abmelden'));
    logoutBtn.addEventListener('click', () => onLogout && onLogout());
    body.appendChild(logoutBtn);
    body.appendChild(renderPasswordSection());
    body.appendChild(renderDownloadSection());
    body.appendChild(renderDesktopSection());
    if (currentUser.isAdmin) {
      const adminBtn = el('button', null, t('Server-Verwaltung (Nutzer, Einladungen, Update) …'));
      adminBtn.addEventListener('click', () => { hide(); onShowAdmin(); });
      body.append(el('h4', null, t('Verwaltung')), adminBtn);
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
    off: t('aus – keine Prüfung'),
    notify: t('nur Hinweis – Installation per scripts/server-update.sh auf dem Server'),
    button: t('per Button – Cron auf dem Server führt die Anforderung innerhalb einer Minute aus'),
    auto: t('automatisch – Cron installiert nachts (mit Backup)'),
  };
  const STATES = { running: t('läuft'), done: t('fertig'), failed: t('fehlgeschlagen') };

  function renderUpdateSection() {
    const box = el('div');
    box.appendChild(el('h4', null, t('Server-Version')));
    const info = note(t('Lade …'));
    box.appendChild(info);
    adminApi.updateStatus().then((u) => {
      info.remove();
      const ver = (x) => String(x || '').replace(/^v/, '');
      const latest = u.error ? t`nicht abrufbar (${tServer(u.error)})` : u.version ? u.available ? t`${u.version} – Update verfügbar` : t`${u.version} – aktuell` : '–';
      const dl = el('dl', 'admin-facts');
      const win = u.installKind === 'windows';
      for (const [k, v] of [[t('Installiert'), u.current], [t('Neueste'), latest], [t('Update-Modus'), win ? t('Windows-Installation – Update per neuem Setup') : `${u.mode}: ${MODES[u.mode] || ''}`]]) dl.append(el('dt', null, k), el('dd', null, v));
      if (win && u.setupUrl && u.available) {
        const dd = el('dd');
        dd.appendChild(Object.assign(el('a', null, t('LatexIDE-Setup.exe herunterladen')), { href: u.setupUrl, rel: 'noopener' }));
        dl.append(el('dt', null, t('Update')), dd);
      }
      if (u.url) {
        const a = Object.assign(el('a', null, t('Release-Notizen')), { href: u.url, target: '_blank', rel: 'noopener' });
        const dd = el('dd');
        dd.appendChild(a);
        dl.append(el('dt'), dd);
      }
      const st = u.status;
      if (st) dl.append(el('dt', null, t('Letzter Lauf')), el('dd', null, `${STATES[st.state] || st.state}${st.to ? ` (${ver(st.from) || '?'} → ${ver(st.to)})` : ''}, ${formatDate(st.at)}`));
      box.appendChild(dl);
      if (st && st.log) {
        const log = el('details');
        log.append(el('summary', null, t('Protokoll des letzten Laufs')), el('pre', 'admin-log', st.log));
        box.appendChild(log);
      }
      // Changing the mode means changing the host cron line, so it stays in the server .env.
      if (!win) box.appendChild(note(t('Modus ändern: UPDATE_MODE in der .env des Servers setzen und die passende Cron-Zeile aus scripts/server-update.sh eintragen, dann Container neu starten.')));
      const busy = u.requested || (st && st.state === 'running');
      if (u.mode === 'button' && !win && u.available && !busy) {
        const btn = el('button', 'primary', t`Jetzt auf ${u.version} aktualisieren`);
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try { await adminApi.requestUpdate(); } catch (e) { btn.disabled = false; return fail(t('Update nicht angefordert'), e); }
          hide();
          onUpdateRequested();
        });
        box.appendChild(btn);
      } else if (busy) box.appendChild(note(t('Update läuft bzw. ist angefordert – Fortschritt im Banner oben.')));
    }).catch((e) => { info.textContent = e.message; });
    return box;
  }

  function renderUserSection() {
    const box = el('div');
    const list = el('div');
    list.id = 'admin-user-list';
    box.append(el('h4', null, t('Konten')), list);
    async function refresh() {
      const { users } = await adminApi.listUsers();
      list.innerHTML = '';
      list.className = 'admin-list';
      for (const u of users) {
        const row = el('div', 'admin-row');
        const name = el('strong', null, u.username);
        if (u.isAdmin) name.appendChild(badge(t('Admin'), 'ok'));
        if (!u.verified) name.appendChild(badge(t('E-Mail unbestätigt'), 'warn'));
        const main = el('div', 'admin-row-main');
        main.append(name, el('span', 'admin-row-meta', t`${u.email} · seit ${formatDate(u.createdAt)}`));
        row.appendChild(main);
        if (!u.verified) {
          const ver = el('button', null, t('E-Mail bestätigen'));
          ver.addEventListener('click', async () => {
            try { await adminApi.verifyUser(u.id); } catch (e) { return fail(t('Nicht bestätigt'), e); }
            refresh();
          });
          row.appendChild(ver);
        }
        if (!u.isAdmin) {
          const del = el('button', 'danger', t('Löschen'));
          del.addEventListener('click', async () => {
            if (!(await askConfirm({ title: t('Konto löschen'), text: t`Konto ${u.username} (${u.email}) mit allen eigenen Projekten endgültig löschen? Das lässt sich nicht rückgängig machen.`, okText: t('Löschen'), danger: true }))) return;
            try { await adminApi.deleteUser(u.id); } catch (e) { return fail(t('Konto nicht gelöscht'), e); }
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
    box.append(el('h4', null, t('SMTP-Server')), status, form);
    const field = (label, type = 'text', cls = '') => {
      const i = el('input');
      i.type = type;
      const l = el('label', `settings-field${type === 'checkbox' ? ' settings-field-checkbox' : ''} ${cls}`);
      if (type === 'checkbox') l.append(i, label);
      else l.append(label, i);
      form.appendChild(l);
      return i;
    };
    const host = field(t('Server (Host)'));
    const port = field(t('Port'), 'number');
    const user = field(t('Benutzer'));
    const pass = field(t('Passwort'), 'password');
    const from = field(t('Absender'), 'text', 'wide');
    const secure = field(t('SSL/TLS von Anfang an (Port 465; sonst setzt Port 587 STARTTLS voraus)'), 'checkbox', 'wide');
    const mode = el('select');
    for (const [v, text] of [['mail', t('per Mail (Bestätigungslink)')], ['admin', t('Admin bestätigt manuell')], ['auto', t('automatisch bei Einladung')]]) {
      const o = el('option', null, text);
      o.value = v;
      mode.appendChild(o);
    }
    const ml = el('label', 'settings-field');
    ml.append(t('Bestätigung neuer Konten'), mode);
    const saveBtn = el('button', 'primary', t('Speichern'));
    const testBtn = el('button', null, t('Testmail an mich senden'));
    const actions = el('div', 'admin-actions');
    actions.append(saveBtn, testBtn);
    box.append(el('h4', null, t('Kontobestätigung')), ml, actions);
    let loaded = null;
    // Stored password is only reused for the same host/port/user (#169).
    const needsPass = () => !!(loaded && loaded.smtp.passwordSet && host.value.trim() && (host.value.trim() !== loaded.smtp.host || (Number(port.value) || 587) !== (Number(loaded.smtp.port) || 587) || user.value.trim() !== loaded.smtp.user));
    const syncPass = () => { pass.required = needsPass(); };
    for (const i of [host, port, user]) i.addEventListener('input', syncPass);
    const apply = (st) => {
      loaded = st;
      host.value = st.smtp.host; port.value = st.smtp.port; secure.checked = st.smtp.secure;
      user.value = st.smtp.user; from.value = st.smtp.from; pass.value = '';
      pass.placeholder = st.smtp.passwordSet ? t('(gesetzt – leer lassen zum Beibehalten; bei neuem Host/Port/Benutzer Pflicht)') : '';
      syncPass();
      mode.value = st.verifyMode;
      mode.querySelector('option[value="mail"]').disabled = !st.smtpConfigured;
      status.textContent = { ui: t('SMTP aus diesen Einstellungen.'), env: t('SMTP aus der Server-.env (Host leeren/ausfüllen überschreibt).'), none: t('Kein SMTP – Mails landen nur im mail-outbox.log; „per Mail“ nicht wählbar.') }[st.smtp.source];
    };
    saveBtn.addEventListener('click', async () => {
      try {
        const smtp = { host: host.value, port: port.value, secure: secure.checked, user: user.value, from: from.value };
        if (pass.value) smtp.pass = pass.value;
        else if (needsPass()) return showMessage({ title: t('SMTP-Passwort fehlt'), text: t('Host, Port oder Benutzer geändert: Bitte das SMTP-Passwort neu eingeben.') });
        apply(await adminApi.saveMail({ smtp, verifyMode: mode.value }));
        showMessage({ title: t('Gespeichert') });
      } catch (e) { fail(t('Nicht gespeichert'), e); }
    });
    testBtn.addEventListener('click', async () => {
      try { showMessage({ title: t('Testmail'), text: t`Testmail gesendet an ${(await adminApi.testMail()).to}.` }); } catch (e) { fail(t('Testmail fehlgeschlagen'), e); }
    });
    adminApi.getMail().then(apply).catch((e) => { status.textContent = e.message; });
    return box;
  }

  function renderLimitsSection() {
    const box = el('div');
    const form = el('div', 'admin-form');
    box.append(el('h4', null, t('Limits')), note(t('Werte wirken sofort ohne Neustart. Vorgabe = Wert aus der Server-.env bzw. eingebauter Standard.')), form);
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
    const saveBtn = el('button', 'primary', t('Speichern'));
    const actions = el('div', 'admin-actions');
    actions.appendChild(saveBtn);
    box.appendChild(actions);
    const apply = ({ limits }) => {
      for (const [k, i] of Object.entries(inputs)) { i.value = limits[k].value; i.max = limits[k].max; i.title = t`Vorgabe: ${limits[k].default}`; }
    };
    saveBtn.addEventListener('click', async () => {
      try {
        const body = {};
        for (const [k, i] of Object.entries(inputs)) body[k] = i.value;
        apply(await adminApi.saveLimits(body));
        showMessage({ title: t('Gespeichert') });
      } catch (e) { showMessage({ title: t('Limits nicht gespeichert'), text: limitError(e.data?.error ?? e.message) }); }
    });
    adminApi.getLimits().then(apply).catch((e) => box.appendChild(note(e.message)));
    return box;
  }

  function renderSecuritySection() {
    const box = el('div');
    const filter = el('select');
    const list = el('div', 'admin-list');
    box.append(el('h4', null, t('Sicherheitsereignisse')), note(t('Letzte 200 Einträge des Audit-Logs (audit.log im Datenordner). Es enthält keine Passwörter oder Tokens.')), filter, list);
    let known = new Set(['']);
    const load = () => adminApi.getAudit(filter.value).then(({ entries }) => {
      for (const e of entries) known.add(e.event);
      if (filter.options.length !== known.size) {
        const cur = filter.value;
        filter.innerHTML = '';
        for (const ev of known) filter.appendChild(Object.assign(el('option', null, ev || t('Alle Ereignisse')), { value: ev }));
        filter.value = cur;
      }
      list.innerHTML = '';
      if (!entries.length) return list.appendChild(note(t('Keine Einträge.')));
      for (const e of entries) {
        const row = el('div', 'admin-row');
        const main = el('div', 'admin-row-main');
        main.append(el('strong', null, e.event), el('span', 'admin-row-meta', [formatDate(e.t), e.ip, e.user && t`Nutzer ${e.userName || e.user}`, e.login, e.tool, e.path].filter(Boolean).join(' · ')));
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
    const createBtn = el('button', 'primary', t('+ Neue Einladung erstellen'));
    const list = el('div', 'admin-list');
    const empty = note(t('Noch keine Einladungen erstellt.'));
    // Neuer Link bleibt sichtbar und markierbar, auch wenn das Kopieren nicht geht.
    const link = Object.assign(el('input'), { type: 'text', readOnly: true });
    link.setAttribute('aria-label', t('Neuer Einladungslink'));
    link.style.cssText = 'flex:1;min-width:0';
    link.addEventListener('focus', () => link.select());
    const copyBtn = Object.assign(el('button', 'btn-secondary', t('Kopieren')), { type: 'button' });
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(link.value);
      copyBtn.textContent = ok ? t('Kopiert') : t('Markiert – Strg+C drücken');
      if (!ok) link.focus();
    });
    const linkRow = el('div', 'admin-row hidden');
    linkRow.append(link, copyBtn);
    box.append(
      el('h4', null, t('Einladungen')),
      note(t('Ein Link ist 7 Tage gültig und einmal verwendbar. Er wird nicht automatisch versendet – selbst an die Person schicken (Mail, Messenger …).')),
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
          ? [t('Verwendet'), 'ok', t`von ${invite.usedByEmail} am ${formatDate(invite.usedAt || invite.createdAt)}`]
          : invite.expired
            ? [t('Abgelaufen'), '', t`erstellt ${formatDate(invite.createdAt)}`]
            : [t('Offen'), 'warn', t`gültig bis ${formatDate(invite.expiresAt)}`];
        const main = el('div', 'admin-row-main');
        const title = el('strong', null, t('Einladung'));
        title.appendChild(badge(label, kind));
        main.append(title, el('span', 'admin-row-meta', meta));
        row.appendChild(main);
        if (!invite.usedByEmail && !invite.expired) {
          const revokeBtn = el('button', 'danger', t('Widerrufen'));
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
        copyBtn.textContent = t('Kopieren');
        link.focus();
        await refresh();
      } catch (e) {
        fail(t('Einladung nicht erstellt'), e);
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
