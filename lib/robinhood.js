'use strict';
// Official Robinhood Trading MCP (remote, OAuth 2.1 + PKCE + dynamic client registration).
// Replaces the local robinhood-for-agents server, so no PC or keychain is needed.
const crypto = require('crypto');
const store = require('./store');

const MCP_URL = process.env.RH_MCP_URL || 'https://agent.robinhood.com/mcp/trading';
const AS_META_URL = process.env.RH_AS_META_URL || 'https://agent.robinhood.com/.well-known/oauth-authorization-server';
const FILE = 'robinhood.json';
// Robinhood only accepts loopback (localhost) redirects for self-registered clients; public HTTPS
// callbacks end on robinhood.com/oauth/error ("Uh oh!"). After approving, the browser lands on this
// localhost address (which fails to load); the user pastes that address into the dashboard.
const REDIRECT_URI = process.env.RH_REDIRECT_URI || 'http://localhost:8765/callback';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function metadata() {
  const res = await fetch(AS_META_URL, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Robinhood OAuth metadata: HTTP ${res.status}`);
  return res.json();
}

function getState() { return store.readJSON(FILE, {}); }
function setState(fn) { return store.update(FILE, {}, fn); }

function status() {
  const s = getState();
  return {
    connected: !!s.tokens?.refresh_token || !!(s.tokens?.access_token && s.tokens.expires_at > Date.now()),
    connectedAt: s.connectedAt || null,
    accessExpiresAt: s.tokens?.expires_at || null,
    lastError: s.lastError || null,
    tools: (s.tools || []).map(t => t.name),
  };
}

async function beginAuth(redirectUri = REDIRECT_URI) {
  const meta = await metadata();
  let s = getState();
  if (!s.client_id || s.redirect_uri !== redirectUri) {
    const reg = await fetch(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Silly Stock Selector',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: (meta.scopes_supported || ['internal']).join(' '),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await reg.json().catch(() => ({}));
    if (!reg.ok || !body.client_id) throw new Error(`Client registration failed: HTTP ${reg.status} ${JSON.stringify(body).slice(0, 300)}`);
    s = setState(cur => ({ ...cur, client_id: body.client_id, redirect_uri: redirectUri }));
  }
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(24));
  setState(cur => ({ ...cur, pending: { state, verifier, created: Date.now() } }));
  const u = new URL(meta.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', s.client_id);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('state', state);
  u.searchParams.set('scope', (meta.scopes_supported || ['internal']).join(' '));
  u.searchParams.set('resource', MCP_URL);
  return u.toString();
}

async function tokenRequest(params) {
  const meta = await metadata();
  const res = await fetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Token request failed: HTTP ${res.status} ${body.error || ''} ${body.error_description || ''}`.trim());
  return body;
}

function saveTokens(body) {
  setState(cur => ({
    ...cur,
    tokens: {
      access_token: body.access_token,
      refresh_token: body.refresh_token || cur.tokens?.refresh_token,
      expires_at: Date.now() + ((body.expires_in || 3600) - 60) * 1000,
    },
    lastError: null,
  }));
}

async function finishAuth({ code, state }) {
  const s = getState();
  if (!s.pending || s.pending.state !== state || Date.now() - s.pending.created > 15 * 60 * 1000) {
    throw new Error('Sign-in session expired or did not match. Click "Connect Robinhood" again.');
  }
  const body = await tokenRequest({
    grant_type: 'authorization_code', code, redirect_uri: s.redirect_uri,
    client_id: s.client_id, code_verifier: s.pending.verifier, resource: MCP_URL,
  });
  saveTokens(body);
  setState(cur => { delete cur.pending; cur.connectedAt = new Date().toISOString(); return cur; });
  // Cache tool list for the dashboard.
  try { const c = await connect(); setState(cur => ({ ...cur, tools: c.tools.map(t => ({ name: t.name, description: (t.description || '').slice(0, 200) })) })); } catch {}
}

// Accepts the full address the browser landed on (or just the query string) after approving.
async function finishFromUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Paste the full address from the page that failed to load.');
  let params;
  try { params = new URL(raw.startsWith('http') ? raw : `http://x/?${raw.replace(/^[^?]*\?/, '')}`).searchParams; }
  catch { throw new Error('That does not look like a web address.'); }
  if (params.get('error')) throw new Error(`Robinhood said: ${params.get('error')} ${params.get('error_description') || ''}`.trim());
  const code = params.get('code'), state = params.get('state');
  if (!code || !state) throw new Error('The address is missing the code. Copy the whole address bar, starting with http://localhost.');
  return finishAuth({ code, state });
}

function disconnect() { setState(cur => ({ client_id: cur.client_id, redirect_uri: cur.redirect_uri })); }

async function accessToken(force = false) {
  const s = getState();
  if (!s.tokens) throw new Error('Robinhood is not connected.');
  if (!force && s.tokens.access_token && s.tokens.expires_at > Date.now()) return s.tokens.access_token;
  if (!s.tokens.refresh_token) throw new Error('Robinhood session expired. Reconnect from the dashboard.');
  try {
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: s.tokens.refresh_token, client_id: s.client_id, resource: MCP_URL });
    saveTokens(body);
    return body.access_token;
  } catch (e) {
    setState(cur => ({ ...cur, lastError: e.message }));
    throw e;
  }
}

// ---------- Minimal MCP Streamable-HTTP client ----------
function parseSse(text) {
  const msgs = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    if (data) { try { msgs.push(JSON.parse(data)); } catch {} }
  }
  return msgs;
}

class McpSession {
  constructor() { this.sessionId = null; this.protocol = '2025-06-18'; this.nextId = 1; }

  async post(payload, { retry = true } = {}) {
    const token = await accessToken();
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    if (this.initialized) headers['MCP-Protocol-Version'] = this.protocol;
    const res = await fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(90000) });
    if (res.status === 401 && retry) { await accessToken(true); return this.post(payload, { retry: false }); }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 202 || payload.id === undefined) return null;
    const text = await res.text();
    if (!res.ok) throw new Error(`Robinhood MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
    const ctype = res.headers.get('content-type') || '';
    const msgs = ctype.includes('text/event-stream') ? parseSse(text) : [JSON.parse(text)];
    const msg = msgs.find(m => m.id === payload.id) || msgs.at(-1);
    if (!msg) throw new Error('Robinhood MCP: empty response');
    if (msg.error) throw new Error(`Robinhood MCP error: ${msg.error.message || JSON.stringify(msg.error)}`);
    return msg.result;
  }

  async request(method, params) { return this.post({ jsonrpc: '2.0', id: this.nextId++, method, params }); }

  async init() {
    const r = await this.request('initialize', {
      protocolVersion: this.protocol,
      capabilities: {},
      clientInfo: { name: 'silly-stock-selector', version: '4.0.0' },
    });
    if (r?.protocolVersion) this.protocol = r.protocolVersion;
    this.initialized = true;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  }

  async listTools() {
    const tools = [];
    let cursor;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {});
      tools.push(...(r?.tools || []));
      cursor = r?.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name, args) {
    const r = await this.request('tools/call', { name, arguments: args || {} });
    const text = (r?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    return { isError: !!r?.isError, text, structured: r?.structuredContent };
  }
}

async function connect() {
  const s = new McpSession();
  await s.init();
  s.tools = await s.listTools();
  setState(cur => ({ ...cur, tools: s.tools.map(t => ({ name: t.name, description: (t.description || '').slice(0, 200) })) }));
  return s;
}

module.exports = { MCP_URL, REDIRECT_URI, status, beginAuth, finishAuth, finishFromUrl, disconnect, connect };
