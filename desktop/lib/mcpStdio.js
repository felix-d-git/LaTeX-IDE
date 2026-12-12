// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// Lokale MCP-Server per stdio (#126 Phase 3) - nur im Hauptprozess der Desktop-App.
// Konfiguration (Befehl, Argumente, Env) liegt nur in <Datenordner>/mcp-stdio.json, geht nie an einen Server.
// Env-Werte sind mit safeStorage verschluesselt, wenn das Betriebssystem es anbietet.
// Prozesse startet das offizielle SDK (StdioClientTransport: cross-spawn, shell:false, Argumente als Array).
// Neue Eintraege kommen nur nach einer Bestaetigung (Befehl im Klartext) hinein.
const fs = require('fs');
const crypto = require('crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const mc = require('../../server/lib/mcpClient');

const MAX_SERVERS = 20;
const CALL_TIMEOUT_MS = 30000;
const MAX_BYTES = 200 * 1024;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const err = (m) => Object.assign(new Error(m), { mcp: true });

// Eingabe pruefen und bereinigen (Befehl = ein Programmname/Pfad, nie ein Shell-String).
function cleanSpec({ name, command, args, env }) {
  if (typeof command !== 'string' || !command.trim() || command.length > 500 || /[\0\r\n]/.test(command)) throw err('Ungueltiger Befehl.');
  if (args !== undefined && (!Array.isArray(args) || args.length > 50 || args.some((a) => typeof a !== 'string' || a.length > 2000 || a.includes('\0')))) throw err('Argumente muessen eine Liste von Texten sein.');
  const e = {};
  for (const [k, v] of Object.entries(env && typeof env === 'object' ? env : {})) {
    if (!ENV_KEY.test(k) || typeof v !== 'string' || v.length > 4000 || v.includes('\0')) throw err(`Ungueltige Umgebungsvariable ${String(k).slice(0, 40)}.`);
    e[k] = v;
  }
  return { name: String(name || command).slice(0, 60), command: command.trim(), args: args || [], env: e };
}

// crypt = { available(), encrypt(text) -> Buffer, decrypt(Buffer) -> text } (Electron safeStorage)
// confirm(spec) -> Promise<boolean> (natives Dialog, zeigt den Befehl im Klartext)
function create({ file, crypt, confirm }) {
  const conns = new Map(); // id -> { client, transport }

  const sealEnv = (env) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, crypt.available() ? `e:${crypt.encrypt(v).toString('base64')}` : `p:${v}`]));
  const openEnv = (env) => Object.fromEntries(Object.entries(env || {}).map(([k, v]) => [k, v.startsWith('e:') ? crypt.decrypt(Buffer.from(v.slice(2), 'base64')) : v.slice(2)]));
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
  };
  const write = (l) => {
    fs.writeFileSync(file, JSON.stringify(l), { mode: 0o600 });
  };
  const find = (l, id) => l.find((s) => s.id === String(id));

  async function close(id) {
    const c = conns.get(id);
    conns.delete(id);
    if (c) await c.client.close().catch(() => {});
  }
  function closeAll() {
    for (const c of conns.values()) if (c.transport.pid) try { process.kill(c.transport.pid); } catch { /* schon beendet */ }
    conns.clear();
  }

  async function connect(s) {
    const old = conns.get(s.id);
    if (old) return old.client;
    const transport = new StdioClientTransport({ command: s.command, args: s.args, env: openEnv(s.env), stderr: 'ignore' });
    const client = new Client({ name: 'LaTeX-IDE', version: '1' });
    transport.onclose = () => conns.get(s.id)?.transport === transport && conns.delete(s.id);
    await client.connect(transport, { timeout: CALL_TIMEOUT_MS });
    conns.set(s.id, { client, transport });
    return client;
  }

  async function refresh(s) {
    try {
      const client = await connect(s);
      const tools = [];
      let cursor;
      for (let i = 0; i < 5; i++) {
        const r = await client.listTools(cursor ? { cursor } : {}, { timeout: CALL_TIMEOUT_MS });
        for (const t of r.tools || []) {
          const c = mc.cleanTool(t);
          if (c) tools.push(c);
        }
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      mc.applyTools(s, tools.slice(0, 200));
      s.status = 'verbunden';
    } catch (e) {
      await close(s.id);
      s.status = `Fehler: ${e.message || 'Start fehlgeschlagen'}`.slice(0, 200);
    }
  }

  async function callTool(s, name, args) {
    const client = await connect(s);
    return mc.resultText(await client.callTool({ name, arguments: args && typeof args === 'object' ? args : {} }, undefined, { timeout: CALL_TIMEOUT_MS, maxTotalTimeout: CALL_TIMEOUT_MS }));
  }

  const view = (s) => ({ id: s.id, ns: s.ns, name: s.name, command: s.command, args: s.args, envNames: Object.keys(s.env || {}), enabled: s.enabled, status: s.status, tools: s.tools.map((t) => ({ name: t.name, description: t.description, perm: s.perms[t.name] || 'ask' })) });

  async function add(spec) {
    const l = read();
    if (l.length >= MAX_SERVERS) throw err(`Hoechstens ${MAX_SERVERS} lokale Server.`);
    const c = cleanSpec(spec);
    if (!(await confirm(c))) throw err('Abgebrochen: Programm nicht erlaubt.');
    const base = mc.slug(`lokal_${c.name}`);
    let ns = base;
    for (let i = 2; l.some((x) => x.ns === ns); i++) ns = `${base.slice(0, 20)}_${i}`;
    const s = { id: crypto.randomBytes(8).toString('hex'), ns, name: c.name, command: c.command, args: c.args, env: sealEnv(c.env), enabled: true, status: 'neu', tools: [], perms: {} };
    await refresh(s);
    write(l.concat(s));
    return view(s);
  }

  // Claude-Desktop-/Cursor-Config: nur Eintraege mit "command"; jeder einzeln bestaetigt.
  async function importConfig(text) {
    let j;
    try {
      j = JSON.parse(String(text || ''));
    } catch {
      throw err('Kein gueltiges JSON.');
    }
    if (!j || typeof j.mcpServers !== 'object' || !j.mcpServers) throw err('Kein "mcpServers"-Objekt gefunden.');
    const added = [];
    const skipped = [];
    for (const [name, c] of Object.entries(j.mcpServers)) {
      if (!c || typeof c !== 'object' || !c.command) continue; // URL-Eintraege uebernimmt der Server
      try {
        added.push(await add({ name, command: c.command, args: c.args, env: c.env }));
      } catch (e) {
        skipped.push({ name, reason: e.message });
      }
    }
    return { added, skipped };
  }

  async function patch({ id, enabled, perms }) {
    const l = read();
    const s = find(l, id);
    if (!s) throw err('Server nicht gefunden.');
    if (typeof enabled === 'boolean') {
      s.enabled = enabled;
      if (!enabled) await close(s.id);
    }
    if (perms && typeof perms === 'object') for (const [t, p] of Object.entries(perms)) if (mc.PERMS.includes(p) && s.tools.some((x) => x.name === t)) s.perms[t] = p;
    write(l);
    return view(s);
  }

  async function reload(id) {
    const l = read();
    const s = find(l, id);
    if (!s) throw err('Server nicht gefunden.');
    await close(s.id);
    await refresh(s);
    write(l);
    return view(s);
  }

  async function remove(id) {
    await close(String(id));
    write(read().filter((s) => s.id !== String(id)));
    return { ok: true };
  }

  return {
    list: async () => ({ servers: read().map(view), encrypted: crypt.available() }),
    add,
    importConfig,
    patch,
    reload,
    remove,
    tools: async () => ({ tools: mc.chatTools(read()).map((t) => ({ ...t, local: true })) }),
    call: async ({ name, arguments: args, confirmed }) => mc.callByName(read(), String(name || ''), args, confirmed === true, { callTool }),
    closeAll,
  };
}

module.exports = { create, cleanSpec };
