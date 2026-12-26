// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const vault = require('./vault');

const DATA_PATH = path.join((process.env.DATA_DIR || path.join(__dirname, '..', '..')), 'auth-data.json');
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 Tage
const RESET_TTL_MS = 60 * 60 * 1000; // 1 Stunde
const VERIFY_TTL_MS = 48 * 60 * 60 * 1000; // 2 Tage
// Desktop/MCP tokens expire after this long without use (sliding, so active installs never notice; #152).
const TOKEN_IDLE_MS = Number(process.env.TOKEN_IDLE_DAYS || 180) * 24 * 60 * 60 * 1000;
const tokenExpired = (t) => Date.now() - Date.parse(t.lastUsedAt || t.createdAt) > TOKEN_IDLE_MS;
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const MCP_PERMS = ['read', 'comment', 'edit', 'create', 'delete', 'move', 'compile'];
const LEGACY_LEVEL_PERMS = { read: ['read'], review: ['read', 'comment'], edit: ['read', 'comment', 'edit'] }; // before load(): migration uses it

function load() {
  if (fs.existsSync(DATA_PATH)) {
    // A damaged file must not silently turn into an empty account list (bootstrapAdmin would then create a new admin): keep a copy and refuse to start.
    let data;
    try {
      data = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8').replace(/^﻿/, ''));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('kein JSON-Objekt');
    } catch (e) {
      try { fs.copyFileSync(DATA_PATH, `${DATA_PATH}.corrupt-${Date.now()}`); } catch (_) { /* best effort */ }
      throw new Error(`auth-data.json ist beschädigt/nicht lesbar (${e.message}). Kopie als .corrupt-* gesichert; Datei prüfen oder aus dem Backup wiederherstellen: ${DATA_PATH}`);
    }
    for (const k of ['users', 'invites', 'resetTokens', 'verifyTokens', 'apiTokens', 'mcpTokens']) if (!Array.isArray(data[k])) data[k] = [];
    if (!data.settings || typeof data.settings !== 'object') data.settings = {};
    data.mcpTokens.forEach(migrateMcpToken);
    // #182: Einladungen nur noch gehasht; Klartext-Altbestand einmalig umstellen (alte Links gelten weiter).
    let migrated = false;
    for (const i of data.invites) {
      if (typeof i.token === 'string') { i.tokenHash = crypto.createHash('sha256').update(i.token).digest('hex'); delete i.token; migrated = true; }
    }
    if (migrated) save(data);
    return data;
  }
  return { users: [], invites: [], resetTokens: [], verifyTokens: [], apiTokens: [], mcpTokens: [], settings: {} };
}

// tmp + rename: a crash mid-write must never leave a truncated auth file behind.
function save(data) {
  const tmp = DATA_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, DATA_PATH);
  vault.writeThrough(DATA_PATH); // synchron, kein 500-ms-Debounce (#161)
}

const data = load();

// Persist-then-swap (#161): mutate a copy, persist it, only then make it the live state. If save() throws,
// the old state stays live and the caller gets the error.
function commit(mutate) {
  const next = structuredClone(data);
  const result = mutate(next);
  save(next);
  Object.assign(data, next);
  return result;
}

function randomToken() {
  return crypto.randomBytes(24).toString('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function findUserByEmail(email) {
  const norm = (email || '').trim().toLowerCase();
  return data.users.find((u) => u.email === norm) || null;
}

function findUserByUsername(name) {
  const norm = (name || '').trim().toLowerCase();
  return data.users.find((u) => u.username && u.username.toLowerCase() === norm) || null;
}

// Login field accepts either the e-mail address or the username.
function findUserByLogin(login) {
  return (login || '').includes('@') ? findUserByEmail(login) : findUserByUsername(login);
}

function findUserById(id) {
  return data.users.find((u) => u.id === id) || null;
}

// Accounts created before e-mail verification existed have no flag -> count as verified.
function isVerified(user) {
  return user.emailVerified !== false;
}

function toPublicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    username: user.username || user.email.split('@')[0],
    isAdmin: !!user.isAdmin,
    createdAt: user.createdAt,
  };
}

// The former hard-coded admin fallback and the old .env.example value are public: never accepted as a
// new password, and an admin still on one gets a one-time password at startup (server/index.js).
const PUBLIC_PASSWORDS = new Set(['bitte-sofort-aendern', 'bitte-ein-echtes-passwort-setzen']);

function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new Error('Passwort muss mindestens 8 Zeichen haben.');
  // bcrypt only looks at the first 72 bytes (#180): reject longer ones instead of silently truncating.
  if (Buffer.byteLength(pw, 'utf8') > 72) throw new Error('Passwort zu lang (max. 72 Byte).');
  if (PUBLIC_PASSWORDS.has(pw)) throw new Error('Dieses Passwort ist öffentlich bekannt, bitte ein anderes wählen.');
}

// mustChangePassword: first-boot admin with a generated one-time password; until it is changed the
// account can only change the password (enforced by authMiddleware, cleared by setPassword).
async function createUser({ email, password, isAdmin, username, emailVerified = true, mustChangePassword = false }) {
  const norm = (email || '').trim().toLowerCase();
  if (!norm || !/^\S+@\S+\.\S+$/.test(norm)) throw new Error('Ungültige E-Mail-Adresse.');
  validatePassword(password);
  if (username !== undefined && !USERNAME_RE.test(username || '')) {
    throw new Error('Benutzername: 3–32 Zeichen, nur Buchstaben, Ziffern, Punkt, Unterstrich, Bindestrich.');
  }
  // Same message for both duplicates would hide which one collides - but the
  // form is invite-gated, so telling an invited person which field to change wins.
  if (findUserByEmail(norm)) throw new Error('Für diese E-Mail-Adresse existiert bereits ein Konto.');
  if (username && findUserByUsername(username)) throw new Error('Dieser Benutzername ist schon vergeben.');
  const passwordHash = await bcrypt.hash(password, 12);
  // bcrypt yields the event loop: a double-submitted registration passes the checks above twice -> check again right before the push.
  if (findUserByEmail(norm)) throw new Error('Für diese E-Mail-Adresse existiert bereits ein Konto.');
  if (username && findUserByUsername(username)) throw new Error('Dieser Benutzername ist schon vergeben.');
  const user = {
    id: crypto.randomUUID(),
    email: norm,
    username: username || null,
    passwordHash,
    isAdmin: !!isAdmin,
    emailVerified: !!emailVerified,
    ...(mustChangePassword ? { mustChangePassword: true } : {}),
    createdAt: new Date().toISOString(),
  };
  save({ ...data, users: [...data.users, user] }); // persist first (#161)
  data.users.push(user);
  return user;
}

// Dummy hash (same cost as real ones, built once) so unknown users / oversized input cost the same bcrypt time (#179).
const dummyHash = bcrypt.hash('dummy-password', 12); // once at start, promise reused
const MAX_LOGIN_PASSWORD = 1024; // coarse cap only: existing accounts with long passwords must still log in (#180)
async function verifyPassword(user, password) {
  // Malformed bodies (password: 123, {}) would make bcrypt throw.
  const pw = password || '';
  const real = !!user && typeof user.passwordHash === 'string';
  if (typeof pw !== 'string' || (user && !real)) return false;
  if (!real || pw.length > MAX_LOGIN_PASSWORD) {
    await bcrypt.compare(pw.slice(0, MAX_LOGIN_PASSWORD), await dummyHash);
    return false;
  }
  return bcrypt.compare(pw, user.passwordHash);
}

// A password change/reset is the reaction to a suspected compromise: desktop and MCP tokens minted
// with the old login are revoked too (#152). Persist first, then apply in memory (#161): if save()
// throws, the old state stays live and the caller gets the error.
async function setPassword(user, newPassword) {
  validatePassword(newPassword);
  // Otherwise the lock could be lifted by "changing" the one-time password to itself.
  if (user.mustChangePassword && (await verifyPassword(user, newPassword))) {
    throw new Error('Bitte ein eigenes Passwort wählen, nicht das Einmal-Passwort.');
  }
  const next = { ...user, passwordHash: await bcrypt.hash(newPassword, 12), passwordChangedAt: new Date().toISOString() };
  delete next.mustChangePassword;
  const apiTokens = data.apiTokens.filter((t) => t.userId !== user.id);
  const mcpTokens = data.mcpTokens.filter((t) => t.userId !== user.id);
  const resetTokens = data.resetTokens.filter((t) => t.userId !== user.id); // #286: offene Reset-Links verfallen
  save({ ...data, users: data.users.map((u) => (u === user ? next : u)), apiTokens, mcpTokens, resetTokens });
  Object.assign(user, next);
  delete user.mustChangePassword;
  data.apiTokens = apiTokens;
  data.mcpTokens = mcpTokens;
  data.resetTokens = resetTokens;
}

// New one-time password for an admin that still has to change it (its file went missing, or a public
// password from before #116). Old sessions end via passwordChangedAt; desktop and MCP tokens are revoked,
// whoever knew the old password could have created some. Returns the number of revoked tokens.
async function resetInitialPassword(user, password) {
  validatePassword(password);
  const next = { ...user, passwordHash: await bcrypt.hash(password, 12), passwordChangedAt: new Date().toISOString(), mustChangePassword: true };
  const apiTokens = data.apiTokens.filter((t) => t.userId !== user.id);
  const mcpTokens = data.mcpTokens.filter((t) => t.userId !== user.id);
  const resetTokens = data.resetTokens.filter((t) => t.userId !== user.id); // #286
  const revoked = data.apiTokens.length + data.mcpTokens.length - apiTokens.length - mcpTokens.length;
  save({ ...data, users: data.users.map((u) => (u === user ? next : u)), apiTokens, mcpTokens, resetTokens });
  Object.assign(user, next);
  Object.assign(data, { apiTokens, mcpTokens, resetTokens });
  return revoked;
}

// --- Invites: admin generates a link, the recipient uses it once to self-register ---

const PENDING = '__pending__'; // Einladung beansprucht, Konto wird gerade angelegt (#178)

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), 'hex');
  const y = Buffer.from(String(b), 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function findInvite(token) {
  const h = hashToken(String(token || ''));
  return data.invites.find((i) => safeEqualHex(i.tokenHash, h)) || null;
}

// Gibt den Klartext-Token einmalig zurück; gespeichert wird nur der Hash (#182).
function createInvite(createdByUserId) {
  const token = randomToken();
  data.invites.push({
    tokenHash: hashToken(token),
    createdBy: createdByUserId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + INVITE_TTL_MS).toISOString(),
    usedBy: null,
    usedAt: null,
  });
  save(data);
  return token;
}

function listInvites() {
  return data.invites.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function getValidInvite(token) {
  const invite = findInvite(token);
  if (!invite) return null;
  if (invite.usedBy) return null;
  if (new Date(invite.expiresAt).getTime() < Date.now()) return null;
  return invite;
}

// Atomar (#178): prüfen + als beansprucht markieren in einem synchronen Schritt, VOR bcrypt/createUser.
// Gibt die Einladung zurück oder null, wenn ungültig/schon beansprucht.
function claimInvite(token) {
  const invite = getValidInvite(token);
  if (!invite) return null;
  const { tokenHash } = invite;
  commit((d) => {
    const i = d.invites.find((x) => x.tokenHash === tokenHash);
    i.usedBy = PENDING;
    i.usedAt = new Date().toISOString();
  });
  return invite;
}

// Anlegen fehlgeschlagen: Einladung wieder freigeben (nur wenn noch beansprucht, nicht widerrufen).
function releaseInvite(token) {
  const invite = findInvite(token);
  if (!invite || invite.usedBy !== PENDING) return;
  const { tokenHash } = invite;
  commit((d) => {
    const i = d.invites.find((x) => x.tokenHash === tokenHash);
    i.usedBy = null;
    i.usedAt = null;
  });
}

// Schließt die Beanspruchung ab; überschreibt nie eine fremde/ungültige Einladung.
function consumeInvite(token, userId) {
  const invite = findInvite(token);
  if (!invite || invite.usedBy !== PENDING) return false;
  const { tokenHash } = invite;
  commit((d) => {
    d.invites.find((x) => x.tokenHash === tokenHash).usedBy = userId;
  });
  return true;
}

// id = tokenHash (aus listInvites); der Klartext-Token ist nach der Erzeugung nicht mehr bekannt.
function revokeInvite(id) {
  data.invites = data.invites.filter((i) => i.tokenHash !== id);
  save(data);
}

// --- Single-use, hashed, short-lived tokens (password reset + e-mail verification) ---

function createOneTimeToken(list, userId, ttl) {
  const token = randomToken();
  data[list] = data[list].filter((t) => t.userId !== userId); // invalidate older ones
  data[list].push({ tokenHash: hashToken(token), userId, expiresAt: new Date(Date.now() + ttl).toISOString() });
  save(data);
  return token;
}

function consumeOneTimeToken(list, token) {
  const tokenHash = hashToken(token || '');
  const entry = data[list].find((t) => t.tokenHash === tokenHash);
  if (!entry) return null;
  data[list] = data[list].filter((t) => t.tokenHash !== tokenHash);
  save(data);
  if (new Date(entry.expiresAt).getTime() < Date.now()) return null;
  return findUserById(entry.userId);
}

const createResetToken = (userId) => createOneTimeToken('resetTokens', userId, RESET_TTL_MS);
const consumeResetToken = (token) => consumeOneTimeToken('resetTokens', token);
const createVerifyToken = (userId) => createOneTimeToken('verifyTokens', userId, VERIFY_TTL_MS);

function consumeVerifyToken(token) {
  const user = consumeOneTimeToken('verifyTokens', token);
  if (!user) return null;
  user.emailVerified = true;
  save(data);
  return user;
}

// --- API tokens for the desktop app (Authorization: Bearer), stored hashed ---

function createApiToken(userId, label) {
  const token = 'lide_' + randomToken();
  data.apiTokens.push({
    id: crypto.randomUUID(),
    tokenHash: hashToken(token),
    userId,
    label: String(label || 'Desktop-App').slice(0, 80),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  });
  save(data);
  return token;
}

let lastUsedSaveAt = 0;
function findUserByApiToken(token) {
  if (!token || !token.startsWith('lide_')) return null;
  const tokenHash = hashToken(token);
  const entry = data.apiTokens.find((t) => t.tokenHash === tokenHash);
  if (!entry || tokenExpired(entry)) return null;
  const user = findUserById(entry.userId);
  if (!user || !isVerified(user)) return null;
  entry.lastUsedAt = new Date().toISOString();
  // ponytail: lastUsedAt is persisted at most once a minute - exact to the minute is enough for "zuletzt benutzt".
  if (Date.now() - lastUsedSaveAt > 60000) {
    lastUsedSaveAt = Date.now();
    save(data);
  }
  return user;
}

function listApiTokens(userId) {
  return data.apiTokens
    .filter((t) => t.userId === userId)
    .map(({ id, label, createdAt, lastUsedAt }) => ({ id, label, createdAt, lastUsedAt }));
}

function revokeApiToken(userId, id) {
  commit((d) => { d.apiTokens = d.apiTokens.filter((t) => !(t.userId === userId && t.id === id)); });
}

// --- MCP tokens (external AI tools): single rights, for all projects (perms) or per selected project (projects), stored hashed ---

// Old tokens had level read|review|edit (+ optional single project); compile was implicit, now off by default.
function migrateMcpToken(t) {
  if (t.perms) return;
  const perms = LEGACY_LEVEL_PERMS[t.level] || ['read'];
  t.perms = t.project ? [] : perms;
  t.projects = t.project ? { [t.project]: perms } : null;
  delete t.level;
  delete t.project;
}

function cleanMcpScope({ perms, projects }) {
  const clean = (list) => {
    if (!Array.isArray(list) || list.some((p) => !MCP_PERMS.includes(p))) throw new Error('Ungültige Rechte.');
    return MCP_PERMS.filter((p) => list.includes(p));
  };
  if (projects && typeof projects === 'object') {
    return { perms: [], projects: Object.fromEntries(Object.entries(projects).map(([id, l]) => [id, clean(l)])) };
  }
  return { perms: clean(perms), projects: null };
}

function createMcpToken(userId, { name, perms, projects }) {
  const scope = cleanMcpScope({ perms, projects });
  const token = 'lmcp_' + randomToken();
  data.mcpTokens.push({
    id: crypto.randomUUID(),
    tokenHash: hashToken(token),
    userId,
    name: String(name || 'KI-Tool').slice(0, 80),
    ...scope,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  });
  save(data);
  return token;
}

// Rights/name can be changed later; the secret stays the same.
function updateMcpToken(userId, id, { name, perms, projects }) {
  const t = data.mcpTokens.find((x) => x.userId === userId && x.id === id);
  if (!t) return false;
  Object.assign(t, cleanMcpScope({ perms, projects }));
  if (name) t.name = String(name).slice(0, 80);
  save(data);
  return true;
}

// -> { user, perms, projects, name } or null (projects null = perms apply to every project)
function findMcpToken(token) {
  if (!token || !token.startsWith('lmcp_')) return null;
  const tokenHash = hashToken(token);
  const entry = data.mcpTokens.find((t) => t.tokenHash === tokenHash);
  const user = entry && !tokenExpired(entry) && findUserById(entry.userId);
  if (!user || !isVerified(user)) return null;
  entry.lastUsedAt = new Date().toISOString(); // in memory; persisted with the next save
  return { user, perms: entry.perms, projects: entry.projects, name: entry.name };
}

// Project folder renamed (newId) or gone/parked (newId null): tokens limited to projects follow it,
// otherwise a new project with the old name would inherit the rights.
function moveMcpProject(oldId, newId) {
  let changed = false;
  for (const t of data.mcpTokens) {
    if (!t.projects || !(oldId in t.projects)) continue;
    const perms = t.projects[oldId];
    delete t.projects[oldId];
    if (newId) t.projects[newId] = perms;
    changed = true;
  }
  if (changed) save(data);
}

function listMcpTokens(userId) {
  return data.mcpTokens
    .filter((t) => t.userId === userId)
    .map(({ id, name, perms, projects, createdAt, lastUsedAt }) => ({ id, name, perms, projects, createdAt, lastUsedAt }));
}

function revokeMcpToken(userId, id) {
  commit((d) => { d.mcpTokens = d.mcpTokens.filter((t) => !(t.userId === userId && t.id === id)); });
}

// Removes the account and everything keyed to it (tokens, invites it used stay as history).
// Zotero-Zugang je Nutzer (Literatur importieren); nie über toPublicUser ausgeliefert.
function setZotero(userId, zotero) {
  const user = findUserById(userId);
  if (!user) return;
  if (zotero) user.zotero = zotero;
  else delete user.zotero;
  save(data);
}

// Externe MCP-Server der KI (#126) je Nutzer, inkl. Tokens; nie ueber toPublicUser ausgeliefert.
function setMcpServers(userId, list) {
  const user = findUserById(userId);
  if (!user) return;
  user.mcpServers = list;
  save(data);
}

function setDictionary(userId, words) {
  const user = findUserById(userId);
  if (!user) return;
  save({ ...data, users: data.users.map((u) => (u === user ? { ...u, dictionary: words } : u)) });
  user.dictionary = words;
}

// Admin settings (SMTP, verification mode) live in auth-data.json -> covered by the vault like the accounts.
function getSettings() {
  return data.settings;
}

function setSettings(patch) {
  save({ ...data, settings: { ...data.settings, ...patch } });
  Object.assign(data.settings, patch);
}

function markVerified(id) {
  const user = findUserById(id);
  if (!user) return false;
  user.emailVerified = true;
  data.verifyTokens = data.verifyTokens.filter((t) => t.userId !== id);
  save(data);
  return true;
}

function listUsers() {
  return data.users.slice();
}

function deleteUser(id) {
  commit((d) => {
    d.users = d.users.filter((u) => u.id !== id);
    for (const k of ['apiTokens', 'mcpTokens', 'resetTokens', 'verifyTokens']) d[k] = d[k].filter((t) => t.userId !== id);
  });
}

module.exports = {
  getSettings,
  claimInvite,
  releaseInvite,
  setSettings,
  markVerified,
  moveMcpProject,
  validatePassword,
  deleteUser,
  listUsers,
  setZotero,
  setMcpServers,
  setDictionary,
  findUserByEmail,
  findUserByUsername,
  findUserByLogin,
  findUserById,
  isVerified,
  toPublicUser,
  createUser,
  verifyPassword,
  setPassword,
  resetInitialPassword,
  validatePassword,
  PUBLIC_PASSWORDS,
  createInvite,
  listInvites,
  getValidInvite,
  consumeInvite,
  revokeInvite,
  createResetToken,
  consumeResetToken,
  createVerifyToken,
  consumeVerifyToken,
  createApiToken,
  findUserByApiToken,
  listApiTokens,
  revokeApiToken,
  createMcpToken,
  updateMcpToken,
  findMcpToken,
  listMcpTokens,
  revokeMcpToken,
  MCP_PERMS,
  USERNAME_RE,
  get users() {
    return data.users;
  },
};
