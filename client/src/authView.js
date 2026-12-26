// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
import { authApi } from './api.js';
import { createPasswordForm } from './passwordForm.js';
import { t, tServer } from './i18n.js';

function input(type, placeholder, autocomplete) {
  const el = document.createElement('input');
  el.type = type;
  el.placeholder = placeholder;
  el.autocomplete = autocomplete || (type === 'password' ? 'current-password' : 'email');
  return el;
}

function button(label, onClick, primary) {
  const btn = document.createElement('button');
  btn.textContent = label;
  if (primary) btn.classList.add('primary');
  btn.addEventListener('click', onClick);
  return btn;
}

function linkRow(label, onClick) {
  const row = document.createElement('div');
  row.className = 'auth-link-row';
  row.appendChild(button(label, onClick, false));
  return row;
}

function note(text) {
  const p = document.createElement('p');
  p.className = 'auth-note';
  p.textContent = text || '';
  return p;
}

// Enter in any field submits the form's primary button.
function submitOnEnter(fields, btn) {
  for (const f of fields) f.addEventListener('keydown', (e) => e.key === 'Enter' && btn.click());
}

// Überschrift und Text nach der Registrierung (#270). needsVerification ohne Mail = Admin-Bestätigung
// oder fehlgeschlagener Versand: dann nennt die Servermeldung den Grund, ein Link-Hinweis wäre falsch.
export function registerResult({ needsVerification, message }) {
  if (!needsVerification) return { title: t('Konto angelegt'), text: t('Konto angelegt, du kannst dich jetzt anmelden.') };
  if (!message.includes('Bestätigungsmail an ')) return { title: t('Bestätigung erforderlich'), text: tServer(message) };
  return { title: t('Bitte E-Mail bestätigen'), text: t`${tServer(message)} Erst nach dem Klick auf den Link darin kannst du dich anmelden.` };
}

// Handles the logged-out state of the app: login, invite-gated
// self-registration with e-mail verification, forgot/reset password, and the
// desktop-app connect confirmation. Query params pick the first form:
// ?invite=<token> (admin link), ?verify=<token> (verification mail),
// ?reset=<token> (reset mail), ?desktop=<port>&state=<s> (desktop app login).
export function setupAuthView({ onAuthenticated }) {
  const view = document.getElementById('auth-view');
  const appEl = document.getElementById('app');
  const title = document.getElementById('auth-title');
  const body = document.getElementById('auth-body');
  const errorEl = document.getElementById('auth-error');

  // AGPL §13: source and licenses reachable without login.
  const link = (label, href) => Object.assign(document.createElement('a'), { textContent: label, href, target: '_blank', rel: 'noopener' });
  const legal = note('AGPL-3.0-only · ');
  legal.classList.add('auth-legal');
  legal.append(link(t('Quellcode'), '/source'), ' · ', link(t('Lizenzen'), '/licenses'));
  body.after(legal);

  const params = new URLSearchParams(location.search);
  let mode = params.has('invite') ? 'register' : params.has('reset') ? 'reset' : params.has('verify') ? 'verify' : 'login';
  const inviteToken = params.get('invite') || '';
  const resetToken = params.get('reset') || '';
  const verifyToken = params.get('verify') || '';
  // Nur der feste Desktop-Port (#163): sonst könnte ein lokaler Prozess auf einem eigenen Port den Token abgreifen.
  const desktopPort = params.get('desktop') === '3178' ? '3178' : null;
  const desktopState = params.get('state') || '';
  let info = ''; // message shown above the login form (e.g. after verifying)
  let lastLogin = '';

  function setError(msg) {
    errorEl.textContent = msg || '';
    errorEl.classList.toggle('hidden', !msg);
  }

  // Desktop login must survive the login round-trip, everything else is one-shot.
  function clearQueryParams() {
    const keep = desktopPort ? `?desktop=${desktopPort}&state=${encodeURIComponent(desktopState)}` : '';
    window.history.replaceState({}, '', location.pathname + keep);
  }

  function show() {
    view.classList.remove('hidden');
    appEl.classList.add('hidden');
    render();
  }

  function hide() {
    view.classList.add('hidden');
    appEl.classList.remove('hidden');
  }

  async function withErrorHandling(fn) {
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e.message);
      return e;
    }
  }

  function go(m) {
    mode = m;
    render();
  }

  function renderLogin() {
    title.textContent = desktopPort ? t('Anmelden – Desktop-App verbinden') : t('Anmelden');
    const login = input('text', t('Benutzername oder E-Mail'), 'username');
    login.value = lastLogin;
    const password = input('password', t('Passwort'));
    const rememberRow = document.createElement('label');
    rememberRow.className = 'auth-checkbox-row';
    const rememberInput = document.createElement('input');
    rememberInput.type = 'checkbox';
    rememberInput.checked = true;
    rememberRow.append(rememberInput, document.createTextNode(` ${t('Angemeldet bleiben')}`));
    const resendBox = document.createElement('div');

    const submit = button(
      t('Anmelden'),
      async () => {
        lastLogin = login.value.trim();
        resendBox.innerHTML = '';
        const err = await withErrorHandling(async () => {
          await authApi.login(lastLogin, password.value, rememberInput.checked);
          clearQueryParams();
          onAuthenticated();
        });
        if (err && err.data && err.data.unverified) {
          const msg = note();
          resendBox.append(
            button(t('Bestätigungsmail erneut senden'), () =>
              withErrorHandling(async () => {
                msg.textContent = tServer((await authApi.resendVerification(lastLogin)).message);
              })
            ),
            msg
          );
        }
      },
      true
    );
    submitOnEnter([login, password], submit);

    if (info) body.append(note(info));
    body.append(login, password, rememberRow, submit, resendBox, linkRow(t('Passwort vergessen?'), () => go('forgot')));
    info = '';
    login.focus();
  }

  // Verbrauchte oder ungültige Links zeigen kein Formular (#294). Andere Fehler (Limit, Netz): Formular,
  // die Registrierung prüft ohnehin selbst.
  function renderRegister() {
    title.textContent = t('Konto erstellen (per Einladungslink)');
    const wait = note(t('Einladungslink wird geprüft …'));
    body.append(wait);
    authApi.checkInvite(inviteToken).then(() => true, (e) => e.status !== 400).then((usable) => {
      if (!wait.isConnected) return; // inzwischen andere Ansicht
      body.innerHTML = '';
      if (usable) return renderRegisterForm();
      clearQueryParams();
      title.textContent = t('Einladung ungültig');
      body.append(note(t('Der Einladungslink ist ungültig, abgelaufen oder bereits verwendet. Bitte einen neuen Link anfordern.')), linkRow(t('Zur Anmeldung'), () => go('login')));
    });
  }

  function renderRegisterForm() {
    const username = input('text', t('Benutzername (3–32 Zeichen)'), 'username');
    const email = input('email', t('E-Mail'));
    const password = input('password', t('Passwort (mind. 8 Zeichen)'), 'new-password');
    const passwordConfirm = input('password', t('Passwort wiederholen'), 'new-password');

    const submit = button(
      t('Konto erstellen'),
      () =>
        withErrorHandling(async () => {
          if (!inviteToken) throw new Error(t('Registrierung nur mit Einladungslink möglich.'));
          if (password.value !== passwordConfirm.value) throw new Error(t('Passwörter stimmen nicht überein.'));
          const res = await authApi.register(inviteToken, username.value.trim(), email.value.trim(), password.value);
          clearQueryParams();
          const done = registerResult(res);
          title.textContent = done.title;
          body.innerHTML = '';
          body.append(note(done.text), linkRow(t('Zur Anmeldung'), () => go('login')));
        }),
      true
    );
    submitOnEnter([username, email, password, passwordConfirm], submit);

    body.append(username, email, password, passwordConfirm, submit, linkRow(t('Schon ein Konto? Anmelden'), () => go('login')));
  }

  function renderVerify() {
    title.textContent = t('E-Mail-Adresse bestätigen');
    const msg = note(t('Wird bestätigt …'));
    body.append(msg);
    withErrorHandling(async () => {
      const { message } = await authApi.verify(verifyToken);
      clearQueryParams();
      info = tServer(message);
      go('login');
    }).then((err) => {
      if (!err) return;
      msg.textContent = '';
      clearQueryParams();
      body.append(linkRow(t('Zur Anmeldung'), () => go('login')));
    });
  }

  function renderForgot() {
    title.textContent = t('Passwort vergessen');
    const login = input('text', t('Benutzername oder E-Mail'), 'username');
    login.value = lastLogin;
    const msg = note();

    const submit = button(
      t('Link anfordern'),
      () =>
        withErrorHandling(async () => {
          msg.textContent = tServer((await authApi.forgotPassword(login.value.trim())).message);
        }),
      true
    );
    submitOnEnter([login], submit);

    body.append(login, submit, msg, linkRow(t('Zurück zur Anmeldung'), () => go('login')));
  }

  function renderReset() {
    title.textContent = t('Neues Passwort vergeben');
    const password = input('password', t('Neues Passwort (mind. 8 Zeichen)'), 'new-password');
    const passwordConfirm = input('password', t('Passwort wiederholen'), 'new-password');

    const submit = button(
      t('Passwort setzen'),
      () =>
        withErrorHandling(async () => {
          if (password.value !== passwordConfirm.value) throw new Error(t('Passwörter stimmen nicht überein.'));
          await authApi.resetPassword(resetToken, password.value);
          clearQueryParams();
          info = t('Passwort geändert. Alle anderen Sitzungen wurden abgemeldet.');
          go('login');
        }),
      true
    );
    submitOnEnter([password, passwordConfirm], submit);

    body.append(password, passwordConfirm, submit);
  }

  const RENDERERS = { login: renderLogin, register: renderRegister, forgot: renderForgot, reset: renderReset, verify: renderVerify };

  function render() {
    setError('');
    body.innerHTML = '';
    RENDERERS[mode]();
  }

  // Logged in and the desktop app asked for a token: confirm, then hand the
  // token to the app's local callback (only ever localhost - never a remote host; same origin as the app so it shares the offline cache).
  function showDesktopConnect(user) {
    if (!desktopPort) return false;
    view.classList.remove('hidden');
    appEl.classList.add('hidden');
    setError('');
    body.innerHTML = '';
    title.textContent = t('Desktop-App verbinden');
    const cancel = () => {
      window.history.replaceState({}, '', location.pathname);
      location.reload();
    };
    body.append(
      note(
        t`Die LaTeX-IDE-Desktop-App auf diesem Rechner (Port ${desktopPort}) möchte sich mit deinem Konto „${user.username}“ verbinden. Sie darf dann in deinem Namen Projekte öffnen und bearbeiten. Verbindungen kannst du jederzeit in den Einstellungen widerrufen.`
      ),
      button(
        t('Verbinden'),
        () =>
          withErrorHandling(async () => {
            const label = `Desktop-App (${navigator.platform || 'Rechner'}, ${new Date().toLocaleDateString('de-DE')})`;
            const { token } = await authApi.createDesktopToken(label);
            location.href = `http://localhost:${desktopPort}/desktop-callback?token=${encodeURIComponent(token)}&state=${encodeURIComponent(desktopState)}`;
          }),
        true
      ),
      linkRow(t('Abbrechen'), cancel)
    );
    return true;
  }

  // Logged in with a generated one-time password (first start without ADMIN_PASSWORD, or an admin migrated
  // off the old public fallback): the server refuses everything but the password change until then,
  // so this replaces the app.
  function showPasswordChange(user) {
    if (!user.mustChangePassword) return false;
    view.classList.remove('hidden');
    appEl.classList.add('hidden');
    setError('');
    body.innerHTML = '';
    title.textContent = t('Eigenes Passwort festlegen');
    const form = createPasswordForm({ noteClass: 'auth-note', onChanged: () => location.reload(), onError: setError });
    form.current.placeholder = t('Einmal-Passwort');
    const logout = async () => {
      await authApi.logout().catch(() => {});
      location.reload();
    };
    body.append(
      note(
        t`Angemeldet als „${user.username}“ mit dem Einmal-Passwort aus der Datei initial-admin-password.txt. Bitte jetzt ein eigenes Passwort festlegen, vorher ist nichts anderes möglich. Die Datei wird danach gelöscht.`
      ),
      ...form.nodes,
      linkRow(t('Abmelden'), logout)
    );
    form.current.focus();
    return true;
  }

  return { show, hide, showDesktopConnect, showPasswordChange };
}
