// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
// OAuth des MCP-Standards fuer Remote-Server (#126 Phase 4b): Authorization Code + PKCE + Dynamic Client Registration
// ueber die Auth-Funktionen des offiziellen SDK. Alle Zustaende (Client-ID, Tokens, Verifier, state) liegen im
// Eintrag des Nutzers (user.mcpServers[].oauth, wie die Header-Secrets) und verlassen den Server nie.
// Alle Anfragen des SDK (Discovery, Registrierung, Token) laufen ueber safeFetch: nur https, SSRF-Pruefung beim
// DNS-Lookup (wie fetchUrl.js), keine Weiterleitungen, Zeit- und Groessenlimit.
const https = require('https');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { auth } = require('@modelcontextprotocol/sdk/client/auth.js');
const { safeLookup, isBlocked } = require('./fetchUrl');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_BYTES = 200 * 1024;
const err = (m) => Object.assign(new Error(m), { mcp: true });

// fetch-kompatibel fuer das SDK. allowPrivate nur in Tests (Fake-Server auf Loopback).
function safeFetch({ allowPrivate = false } = {}) {
  return (input, init = {}) => new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(String(input));
    } catch {
      return reject(err('Ungueltige OAuth-Adresse.'));
    }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && (u.protocol !== 'https:' || u.username || u.password || (net.isIP(host) && isBlocked(host)))) return reject(err('OAuth-Adresse ist nicht erlaubt.'));
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    headers['user-agent'] = 'LaTeX-IDE';
    const body = init.body == null ? null : String(init.body);
    if (body !== null) headers['content-length'] = Buffer.byteLength(body);
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: init.method || 'GET', headers, lookup: allowPrivate ? undefined : safeLookup, timeout: 15000 }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) return req.destroy(err('OAuth-Antwort ist zu gross.'));
        chunks.push(c);
      });
      res.on('end', () => resolve(new Response([204, 205, 304].includes(res.statusCode) ? null : Buffer.concat(chunks), { status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).filter(([, v]) => typeof v === 'string')) })));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(err('Zeitueberschreitung bei der OAuth-Anmeldung.')));
    req.on('error', (e) => reject(e.mcp ? e : err(e.code === 'EBLOCKED' ? e.message : `OAuth-Server nicht erreichbar (${e.code || e.message}).`)));
    req.end(body);
  });
}

// SDK-Provider ueber dem Nutzer-Eintrag s.oauth. onRedirect bekommt die Autorisierungs-URL.
function provider(s, redirectUrl, onRedirect) {
  const o = s.oauth;
  return {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return { client_name: 'LaTeX-IDE', redirect_uris: [redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
    },
    state() {
      o.state = crypto.randomBytes(24).toString('base64url');
      o.stateExp = Date.now() + STATE_TTL_MS;
      return o.state;
    },
    clientInformation: () => o.client,
    saveClientInformation: (c) => void (o.client = c),
    tokens: () => o.tokens,
    saveTokens(t) {
      o.tokens = t;
      o.expiresAt = t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : 0;
    },
    saveCodeVerifier: (v) => void (o.verifier = v),
    codeVerifier: () => o.verifier,
    redirectToAuthorization: (url) => onRedirect && onRedirect(url),
  };
}

// Schritt 1: Autorisierungs-URL fuer den Browser des Nutzers (Registrierung + PKCE + state im SDK).
async function start(s, redirectUrl, opts = {}) {
  if (!s.oauth) throw err('Dieser Server nutzt keine OAuth-Anmeldung.');
  s.oauth.tokens = undefined;
  let url = null;
  await auth(provider(s, redirectUrl, (u) => (url = u)), { serverUrl: s.url, fetchFn: safeFetch(opts) });
  if (!url || (url.protocol !== 'https:' && !opts.allowPrivate)) throw err('OAuth-Server lieferte keine gueltige Anmelde-Adresse.');
  s.oauth.redirect = redirectUrl;
  return url.href;
}

// Schritt 2 (Rueckkehr-URL): state muss zu einem offenen Vorgang dieses Nutzers passen (einmalig, 10 min).
async function finish(list, { state, code }, opts = {}) {
  const given = Buffer.from(String(state || ''));
  const s = list.find((x) => {
    const want = x.oauth && x.oauth.state && Buffer.from(x.oauth.state);
    return want && want.length === given.length && crypto.timingSafeEqual(want, given);
  });
  if (!s || s.oauth.stateExp < Date.now()) throw err('Ungueltiger oder abgelaufener state - Anmeldung neu starten.');
  s.oauth.state = undefined;
  s.oauth.stateExp = 0;
  if (!code || typeof code !== 'string') throw err('Kein Code erhalten.');
  try {
    if ((await auth(provider(s, s.oauth.redirect), { serverUrl: s.url, authorizationCode: code, fetchFn: safeFetch(opts) })) !== 'AUTHORIZED') throw err('Anmeldung nicht abgeschlossen.');
  } catch (e) {
    throw e.mcp ? e : err('Der OAuth-Server hat den Code abgelehnt.');
  } finally {
    s.oauth.verifier = undefined;
  }
  return s;
}

// Access-Token kurz vor Ablauf per refresh_token erneuern; scheitert das, bleibt "abgemeldet".
async function ensureFresh(s, opts = {}) {
  const o = s.oauth;
  if (!o || !o.tokens || !o.tokens.refresh_token || !o.expiresAt || o.expiresAt - Date.now() > 60000) return;
  try {
    if ((await auth(provider(s, o.redirect), { serverUrl: s.url, fetchFn: safeFetch(opts) })) !== 'AUTHORIZED') {
      o.tokens = undefined; // Refresh abgelehnt -> neu anmelden (der SDK-Versuch einer neuen Anmeldung hinterliess einen state)
      o.state = undefined;
    }
  } catch {
    // Netzwerkfehler: Token behalten, naechster Aufruf versucht es erneut
  }
}

module.exports = { start, finish, ensureFresh, safeFetch };
