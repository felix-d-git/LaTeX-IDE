// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Throwaway server for API tests: server/ + package.json copied to a temp dir (so the repo's
// .env is never loaded), node_modules via NODE_PATH, fresh DATA_DIR, free port. Not a *.test.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const REPO = path.join(__dirname, '..');
// Admin login of every throwaway server (user "admin"); without ADMIN_PASSWORD the server would
// generate a one-time password that has to be changed first (see initialPassword.test.js).
const ADMIN_PASSWORD = 'test-admin-passwort';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// prepare(dir): runs after copying, before the start (e.g. make dir a git checkout).
async function startServer(extraEnv = {}, { prepare } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lide-api-'));
  fs.cpSync(path.join(REPO, 'server'), path.join(dir, 'server'), { recursive: true });
  for (const f of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) fs.copyFileSync(path.join(REPO, f), path.join(dir, f)); // die letzten beiden für /licenses
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  if (prepare) prepare(dir);
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir, LATEX_IDE_LOCAL: path.join(dir, 'local'), NODE_PATH: path.join(REPO, 'node_modules') };
  for (const k of ['ADMIN_EMAIL', 'ADMIN_USERNAME', 'SMTP_HOST', 'DATA_KEY', 'VAULT_DIR', 'LOCAL_MODE', 'UPDATE_MODE', 'REMOTE_URL']) delete env[k];
  env.ADMIN_PASSWORD = extraEnv.LOCAL_MODE === '1' ? undefined : ADMIN_PASSWORD; // local mode runs without one (installer option 3)
  Object.assign(env, extraEnv);
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]; // extraEnv { X: undefined } = leave X unset
  const child = spawn(process.execPath, [path.join(dir, 'server', 'index.js')], { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      // Windows: child.kill() skips the server's exit handlers, so running TeX grandchildren survive.
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  };
  // Bis zu 60 s: unter Last (mehrere Testläufe gleichzeitig) dauert der Start länger. Bei Fehlstart den
  // Kindprozess beenden, sonst hält er den Testlauf endlos offen.
  const deadline = Date.now() + 60000;
  for (;;) {
    let fail = child.exitCode !== null && 'Server beendet:\n';
    if (!fail) {
      try {
        await fetch(base + '/', { signal: AbortSignal.timeout(10000) });
        break;
      } catch {
        if (Date.now() > deadline) fail = 'Server startet nicht:\n';
      }
    }
    if (fail) {
      await stop();
      throw new Error(fail + log);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // LOCAL_MODE (#163): Start-Schlüssel, den der Server für den Browser-Link erzeugt hat
  const localKey = () => fs.readFileSync(path.join(dataDir, '.launch-key'), 'utf8');
  return { base, dataDir, port, stop, localKey, log: () => log };
}

// One logged-in browser-like client: cookie jar + CSRF header.
function client(base, localKey) {
  const jar = localKey ? { lideLocal: localKey } : {};
  const cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  async function call(method, url, body, headers = {}) {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie(), 'X-CSRF-Token': jar.csrfToken || '', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      jar[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, body: json, text };
  }
  return {
    jar,
    call,
    async login(login, password) {
      await call('GET', '/api/auth/me');
      const r = await call('POST', '/api/auth/login', { login, password });
      if (r.status !== 200) throw new Error('Login fehlgeschlagen: ' + r.text);
      return r.body.user;
    },
  };
}

// Admin + a second verified user (invite -> register [-> verify link from the mail outbox]).
async function adminAndUser(srv, username = 'bob') {
  const admin = client(srv.base);
  await admin.login('admin', ADMIN_PASSWORD);
  const { token } = (await admin.call('POST', '/api/admin/invites')).body;
  const user = client(srv.base);
  await user.call('GET', '/api/auth/me');
  const reg = await user.call('POST', '/api/auth/register', { token, username, email: `${username}@example.test`, password: 'geheim-passwort-123' });
  if (reg.status !== 200) throw new Error('Registrierung: ' + reg.text);
  // Without SMTP the server verifies invitees automatically (no mail); otherwise use the outbox link.
  if (reg.body.needsVerification) {
    const outbox = fs.readFileSync(path.join(srv.dataDir, 'mail-outbox.log'), 'utf8');
    const verify = [...outbox.matchAll(/verify=([\w-]+)/g)].pop()[1];
    await user.call('POST', '/api/auth/verify', { token: verify });
  }
  const u = await user.login(username, 'geheim-passwort-123');
  return { admin, user, userId: u.id };
}

// Ordner eines Projekts aus der Antwort: im Servermodus steht darin nur die projectId (#256).
const rootOf = (srv, body) => path.join(srv.dataDir, 'projects', body.projectId);

module.exports = { startServer, client, adminAndUser, rootOf, ADMIN_PASSWORD };
