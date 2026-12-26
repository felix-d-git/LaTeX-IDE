// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
const fs = require('fs');
const path = require('path');
const vault = require('./lib/vault');

const CONFIG_PATH = path.join(process.env.DATA_DIR || path.join(__dirname, '..'), 'workspace.json');

function loadWorkspace() {
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      // An empty default would be saved over the damaged file (shares, settings gone): keep a copy and stop.
      try { fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.corrupt-${Date.now()}`); } catch (_) { /* best effort */ }
      throw new Error(`${CONFIG_PATH} ist nicht lesbar (${e.message}). Kopie als .corrupt-* gesichert; Datei reparieren oder entfernen.`);
    }
  }
  return { activeRootByUser: {}, recentRootsByUser: {}, mainFileByRoot: {}, settingsByRoot: {} };
}

function saveWorkspace(ws) {
  fs.writeFileSync(CONFIG_PATH + '.tmp', JSON.stringify(ws, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(CONFIG_PATH + '.tmp', CONFIG_PATH);
  vault.writeThrough(CONFIG_PATH); // synchron, kein 500-ms-Debounce (#161)
}

const workspace = loadWorkspace();
if (!workspace.settingsByRoot) workspace.settingsByRoot = {};
if (!workspace.mainFileByRoot) workspace.mainFileByRoot = {};
if (!workspace.activeRootByUser) workspace.activeRootByUser = {};
if (!workspace.recentRootsByUser) workspace.recentRootsByUser = {};
if (!workspace.epochByRoot) workspace.epochByRoot = {};
if (!workspace.sharesByRoot) workspace.sharesByRoot = {};
if (!workspace.rolesByRoot) workspace.rolesByRoot = {}; // root -> { userId: 'reviewer' | 'viewer' }, absent = editor
if (!workspace.shareLinksByRoot) workspace.shareLinksByRoot = {}; // root -> { [Rolle]: link }, siehe getShareLinks
// #182: Share-Tokens nur gehasht speichern; Klartext-Altbestand (Token-String oder .token) einmalig umstellen.
const hashShareToken = (t) => require('crypto').createHash('sha256').update(String(t)).digest('hex');
{
  let migrated = false;
  for (const m of Object.values(workspace.shareLinksByRoot)) {
    for (const [role, l] of Object.entries(m)) {
      const plain = typeof l === 'string' ? l : l && l.token;
      if (typeof plain !== 'string') {
        // Hashed links created before #182's default expiry: give them one too.
        if (l && l.tokenHash && !l.expiresAt) { l.expiresAt = new Date(Date.now() + 30 * 86400000).toISOString(); migrated = true; }
        continue;
      }
      const { token, ...rest } = typeof l === 'string' ? { maxUses: 0, uses: 0 } : l;
      m[role] = { ...rest, tokenHash: hashShareToken(plain), expiresAt: rest.expiresAt || new Date(Date.now() + 30 * 86400000).toISOString() };
      migrated = true;
    }
  }
  if (migrated) saveWorkspace(workspace);
}
if (!workspace.labelsByUser) workspace.labelsByUser = {};
if (!workspace.compileTimesByRoot) workspace.compileTimesByRoot = {}; // root -> [{ ms, at, estimateMs? }], letzte 10 Läufe

// Every root key is absolute + normalized; a relative DATA_DIR (./data) used to store relative ones.
// Persist-then-swap (#161): mutate a copy, persist it, only then make it the live state; on a save error the old state stays.
function commitWs(mutate) {
  const next = structuredClone(workspace);
  mutate(next);
  saveWorkspace(next);
  Object.assign(workspace, next);
}

const rk = (r) => (r ? path.resolve(r) : r);
const ROOT_MAPS = ['sharesByRoot', 'mainFileByRoot', 'settingsByRoot', 'rolesByRoot', 'shareLinksByRoot', 'compileTimesByRoot'];

// One-time: relative roots from older installs -> absolute against the repo root (where index.js
// resolves DATA_DIR). Collisions: the relative entry came from the UI and wins for settings/main
// file; compile times are merged; shares/roles/links were always stored absolute, those win.
function migrateRelativeRoots(ws, base) {
  const abs = (r) => path.resolve(base, r);
  let changed = false;
  for (const m of [ws.activeRootByUser]) {
    for (const [u, r] of Object.entries(m)) if (r && abs(r) !== r) { m[u] = abs(r); changed = true; }
  }
  for (const [u, list] of Object.entries(ws.recentRootsByUser)) {
    if (!Array.isArray(list)) continue;
    const next = [...new Set(list.map(abs))];
    if (next.length !== list.length || next.some((r, i) => r !== list[i])) { ws.recentRootsByUser[u] = next; changed = true; }
  }
  for (const k of ROOT_MAPS) {
    const m = ws[k];
    for (const r of Object.keys(m)) {
      const a = abs(r);
      if (a === r) continue;
      changed = true;
      if (m[a] === undefined) m[a] = m[r];
      else if (k === 'compileTimesByRoot') m[a] = [...m[a], ...m[r]].sort((x, y) => (x.at || 0) - (y.at || 0)).slice(-10);
      else if (k === 'settingsByRoot' || k === 'mainFileByRoot') m[a] = m[r];
      delete m[r];
    }
  }
  return changed;
}
if (migrateRelativeRoots(workspace, path.join(__dirname, '..'))) saveWorkspace(workspace);

// One-time migration: pre-auth workspace.json had a single global
// activeRoot/recentRoots (single-user tool). Once the admin account exists,
// server/index.js calls this once so the admin keeps their previously
// active project instead of starting with an empty dashboard.
function migrateLegacyGlobalState(adminUserId) {
  if (workspace.activeRoot === undefined && workspace.recentRoots === undefined) return;
  if (!workspace.activeRootByUser[adminUserId] && workspace.activeRoot) {
    workspace.activeRootByUser[adminUserId] = path.resolve(__dirname, '..', workspace.activeRoot);
  }
  if (!workspace.recentRootsByUser[adminUserId] && Array.isArray(workspace.recentRoots)) {
    workspace.recentRootsByUser[adminUserId] = [...new Set(workspace.recentRoots.map((r) => path.resolve(__dirname, '..', r)))];
  }
  delete workspace.activeRoot;
  delete workspace.recentRoots;
  saveWorkspace(workspace);
}

function setActiveRoot(userId, root) {
  root = rk(root);
  workspace.activeRootByUser[userId] = root;
  const recent = workspace.recentRootsByUser[userId] || [];
  workspace.recentRootsByUser[userId] = [root, ...recent.filter((r) => r !== root)].slice(0, 10);
  saveWorkspace(workspace);
}

function getActiveRoot(userId) {
  return workspace.activeRootByUser[userId] || null;
}

function getRecentRoots(userId) {
  return workspace.recentRootsByUser[userId] || [];
}

function setMainFile(root, relPath) {
  workspace.mainFileByRoot[rk(root)] = relPath;
  saveWorkspace(workspace);
}

// Gespeicherte Hauptdatei, die nicht (mehr) existiert (extern gelöscht/umbenannt), gilt als nicht gesetzt.
function getMainFile(root) {
  const main = workspace.mainFileByRoot[rk(root)] || null;
  if (main && !fs.existsSync(path.join(root, main))) return null;
  return main;
}

// Datei/Ordner umbenannt oder verschoben: Hauptdatei folgt (auch wenn sie in einem verschobenen Ordner liegt).
function movePathInMainFile(root, oldRel, newRel) {
  const main = workspace.mainFileByRoot[rk(root)];
  if (!main || !newRel) return;
  if (main === oldRel) setMainFile(root, newRel);
  else if (main.startsWith(oldRel + '/')) setMainFile(root, newRel + main.slice(oldRel.length));
}

// Dauer jedes Compile-Laufs (Web + MCP): Basis der Schätzung und des Vergleichs Schätzung/Ist.
function addCompileTime(root, entry) {
  root = rk(root);
  workspace.compileTimesByRoot[root] = [...(workspace.compileTimesByRoot[root] || []), entry].slice(-10);
  saveWorkspace(workspace);
}

function getCompileTimes(root) {
  return workspace.compileTimesByRoot[rk(root)] || [];
}

const DEFAULT_PROJECT_SETTINGS = { compiler: 'pdflatex', stopOnFirstError: false, autocompile: false };

function getProjectSettings(root) {
  return { ...DEFAULT_PROJECT_SETTINGS, ...(workspace.settingsByRoot[rk(root)] || {}) };
}

function setProjectSettings(root, partial) {
  root = rk(root);
  workspace.settingsByRoot[root] = { ...getProjectSettings(root), ...partial };
  saveWorkspace(workspace);
  return workspace.settingsByRoot[root];
}

// --- Sharing: root -> [userId] of members besides the owner ---

function getShares(root) {
  return workspace.sharesByRoot[rk(root)] || [];
}

function setShares(root, userIds) {
  root = rk(root);
  commitWs((w) => {
    if (userIds.length) w.sharesByRoot[root] = userIds;
    else delete w.sharesByRoot[root];
  });
}

const SHARE_ROLES = ['editor', 'reviewer', 'viewer'];

function getRole(root, userId) {
  return (workspace.rolesByRoot[rk(root)] || {})[userId] || 'editor';
}

function setRole(root, userId, role) {
  root = rk(root);
  const m = { ...(workspace.rolesByRoot[root] || {}) };
  if (role === 'editor') delete m[userId];
  else m[userId] = role;
  commitWs((w) => {
    if (Object.keys(m).length) w.rolesByRoot[root] = m;
    else delete w.rolesByRoot[root];
  });
}

// Link je Rolle: { token, maxUses (0 = unbegrenzt), uses }. Alte Einträge waren nur der Token-String.
function getShareLinks(root) {
  const m = {};
  for (const [role, l] of Object.entries(workspace.shareLinksByRoot[rk(root)] || {})) {
    m[role] = typeof l === 'string' ? { token: l, maxUses: 0, uses: 0 } : l;
  }
  return m;
}

function setShareLink(root, role, link) {
  root = rk(root);
  const m = { ...getShareLinks(root) };
  if (link) m[role] = link;
  else delete m[role];
  commitWs((w) => {
    if (Object.keys(m).length) w.shareLinksByRoot[root] = m;
    else delete w.shareLinksByRoot[root];
  });
}

// Ohne Token-Hash, für die Anzeige (Klartext gibt es nur bei Erzeugung).
function getShareLinksPublic(root) {
  const m = {};
  for (const [role, { tokenHash, token, ...rest }] of Object.entries(getShareLinks(root))) m[role] = rest;
  return m;
}

function findShareLink(token) {
  const h = Buffer.from(hashShareToken(token), 'hex');
  for (const [root, m] of Object.entries(workspace.shareLinksByRoot)) {
    for (const role of SHARE_ROLES) {
      const l = getShareLinks(root)[role];
      if (!l || !l.tokenHash) continue;
      const x = Buffer.from(l.tokenHash, 'hex');
      if (x.length !== h.length || !require('crypto').timingSafeEqual(x, h)) continue;
      if (l.expiresAt && new Date(l.expiresAt).getTime() < Date.now()) return null;
      return { root, role, ...l };
    }
  }
  return null;
}

// Nach einem Beitritt hochzählen; Limit erreicht → Link ungültig.
function useShareLink(root, role) {
  const l = getShareLinks(root)[role];
  if (!l) return;
  const uses = l.uses + 1;
  setShareLink(root, role, l.maxUses && uses >= l.maxUses ? null : { ...l, uses });
}

function sharedRootsFor(userId) {
  return Object.keys(workspace.sharesByRoot).filter((r) => workspace.sharesByRoot[r].includes(userId));
}

// Project folder moved (rename, trash, archive, restore): carry its per-root settings/main file/shares
// over. Leftovers of an earlier project at the target are dropped first, never mixed in.
// activeTo: where users who had it open/recent now point (null = forget it, e.g. trash/archive).
// Project identity fallback where inode numbers are useless (Windows: 0): bumped on create/rename/trash.
function bumpEpoch(root) {
  root = rk(root);
  workspace.epochByRoot[root] = (workspace.epochByRoot[root] || 0) + 1;
}
const getEpoch = (root) => workspace.epochByRoot[rk(root)] || 0;

function moveRoot(oldRoot, newRoot, activeTo = newRoot) {
  oldRoot = rk(oldRoot);
  newRoot = rk(newRoot);
  activeTo = rk(activeTo);
  if (oldRoot === newRoot) return;
  bumpEpoch(oldRoot);
  bumpEpoch(newRoot);
  for (const [u, r] of Object.entries(workspace.activeRootByUser)) {
    if (r !== oldRoot) continue;
    if (activeTo) workspace.activeRootByUser[u] = activeTo;
    else delete workspace.activeRootByUser[u];
  }
  for (const [u, list] of Object.entries(workspace.recentRootsByUser)) {
    if (!Array.isArray(list) || !list.includes(oldRoot)) continue;
    workspace.recentRootsByUser[u] = [...new Set(list.map((r) => (r === oldRoot ? activeTo : r)).filter(Boolean))];
  }
  for (const k of ROOT_MAPS) {
    delete workspace[k][newRoot];
    if (workspace[k][oldRoot] === undefined) continue;
    workspace[k][newRoot] = workspace[k][oldRoot];
    delete workspace[k][oldRoot];
  }
  saveWorkspace(workspace);
}

// Kopiertes Projekt: nur Hauptdatei und Einstellungen (Compiler ...) übernehmen, nicht Freigaben/Rollen/Zeiten.
function copyRoot(oldRoot, newRoot) {
  oldRoot = rk(oldRoot);
  newRoot = rk(newRoot);
  for (const k of ['mainFileByRoot', 'settingsByRoot']) {
    if (workspace[k][oldRoot] !== undefined) workspace[k][newRoot] = structuredClone(workspace[k][oldRoot]);
  }
  saveWorkspace(workspace);
}

// Project deleted, or a new one created at a path an old one used: forget everything per-root.
function dropRoot(root) {
  root = rk(root);
  for (const k of ROOT_MAPS) delete workspace[k][root];
  bumpEpoch(root);
  saveWorkspace(workspace);
}

// Project copy: only project settings (compiler, main file, ...) go along - never shares, roles or share links.
function copyRoot(srcRoot, destRoot) {
  srcRoot = rk(srcRoot);
  destRoot = rk(destRoot);
  for (const k of ['mainFileByRoot', 'settingsByRoot']) {
    if (workspace[k][srcRoot] === undefined) continue;
    workspace[k][destRoot] = JSON.parse(JSON.stringify(workspace[k][srcRoot]));
  }
  saveWorkspace(workspace);
}

// Account deleted: drop the user's own state, their memberships, and every
// per-root entry for projects below ownDir (the deleted projects folder).
function purgeUser(userId, ownDir) {
  delete workspace.activeRootByUser[userId];
  delete workspace.recentRootsByUser[userId];
  delete workspace.labelsByUser[userId];
  const own = (r) => r === ownDir || r.startsWith(ownDir + require('path').sep);
  for (const k of ROOT_MAPS) {
    for (const r of Object.keys(workspace[k])) if (own(r)) delete workspace[k][r];
  }
  for (const m of Object.values(workspace.rolesByRoot)) delete m[userId];
  for (const r of Object.keys(workspace.sharesByRoot)) {
    workspace.sharesByRoot[r] = workspace.sharesByRoot[r].filter((id) => id !== userId);
    if (!workspace.sharesByRoot[r].length) delete workspace.sharesByRoot[r];
  }
  saveWorkspace(workspace);
}

// --- Labels: pro Nutzer privat. assign: Projektschlüssel (eigene: Ordnername, geteilte: Root-Pfad) -> [labelId] ---

const LABEL_COLORS = ['#c0392b', '#e67e22', '#d4ac0d', '#27ae60', '#16a085', '#2980b9', '#8e44ad', '#7f8c8d'];

function labelData(userId) {
  return (workspace.labelsByUser[userId] ||= { labels: [], assign: {} });
}

function getLabels(userId) {
  return labelData(userId);
}

function addLabel(userId, name, color) {
  const l = { id: require('crypto').randomUUID(), name, color };
  labelData(userId).labels.push(l);
  saveWorkspace(workspace);
  return l;
}

function updateLabel(userId, id, patch) {
  const l = labelData(userId).labels.find((x) => x.id === id);
  if (!l) return null;
  Object.assign(l, patch);
  saveWorkspace(workspace);
  return l;
}

function deleteLabel(userId, id) {
  const d = labelData(userId);
  d.labels = d.labels.filter((l) => l.id !== id);
  for (const k of Object.keys(d.assign)) {
    d.assign[k] = d.assign[k].filter((x) => x !== id);
    if (!d.assign[k].length) delete d.assign[k];
  }
  saveWorkspace(workspace);
}

function assignLabel(userId, keys, id, on) {
  const d = labelData(userId);
  if (!d.labels.some((l) => l.id === id)) return false;
  for (const k of keys) {
    const cur = (d.assign[k] || []).filter((x) => x !== id);
    if (on) cur.push(id);
    if (cur.length) d.assign[k] = cur;
    else delete d.assign[k];
  }
  saveWorkspace(workspace);
  return true;
}

// Projekt umbenannt/endgültig gelöscht: Zuweisung mitnehmen bzw. verwerfen.
function moveLabelKey(userId, oldKey, newKey) {
  const d = labelData(userId);
  if (d.assign[oldKey] === undefined) return;
  if (newKey) d.assign[newKey] = d.assign[oldKey];
  delete d.assign[oldKey];
  saveWorkspace(workspace);
}

// Tracks hashes of content this server itself just wrote, so the
// file watcher can tell "external edit" (e.g. Claude Code) apart from
// our own save round-trip and only flash-highlight real external changes.
// Keyed by absolute path: every new project has a main.tex, a relative key collides across projects.
const selfWrites = new Map(); // path.resolve(abs) -> { hash, at }
const SELF_WRITE_TTL_MS = 10000; // entries without a watcher echo (binary, no watcher) expire

function markSelfWrite(abs, content) {
  selfWrites.set(path.resolve(abs), { hash: require('crypto').createHash('sha1').update(content).digest('hex'), at: Date.now() });
}

// true = this change is the echo of our own write (entry consumed).
function takeSelfWrite(abs, hash) {
  const k = path.resolve(abs);
  const e = selfWrites.get(k);
  if (!e) return false;
  if (Date.now() - e.at > SELF_WRITE_TTL_MS) { selfWrites.delete(k); return false; }
  if (e.hash !== hash) return false;
  selfWrites.delete(k);
  return true;
}

module.exports = {
  SHARE_ROLES,
  hashShareToken,
  getShareLinksPublic,
  copyRoot,
  workspace,
  migrateLegacyGlobalState,
  setActiveRoot,
  getActiveRoot,
  getRecentRoots,
  setMainFile,
  getMainFile,
  movePathInMainFile,
  copyRoot,
  getProjectSettings,
  setProjectSettings,
  addCompileTime,
  getCompileTimes,
  markSelfWrite,
  takeSelfWrite,
  getShares,
  setShares,
  sharedRootsFor,
  dropRoot,
  getEpoch,
  getRole,
  setRole,
  getShareLinks,
  setShareLink,
  findShareLink,
  useShareLink,
  moveRoot,
  migrateRelativeRoots,
  purgeUser,
  LABEL_COLORS,
  getLabels,
  addLabel,
  updateLabel,
  deleteLabel,
  assignLabel,
  moveLabelKey,
};
