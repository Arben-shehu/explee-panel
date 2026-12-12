#!/usr/bin/env node
/**
 * Explee panel: one Node process (no framework), like the bclaude controller.
 *   /api/login, /api/logout, /api/me     admin-code session (cookie)
 *   /api/tools/:name                      every panel action (tools.js), for the React UI
 *   /mcp                                  the same actions for Claude (bearer PANEL_MCP_TOKEN)
 *   everything else                       the built React app (web/dist)
 * Sync of every account runs every SYNC_INTERVAL_MIN minutes (default 10).
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCrypto, safeEqual } from './crypto.js';
import { openDb } from './db.js';
import { makeClient, syncFor } from './providers.js';
import { RESUMABLE, runImport } from './imports.js';
import { callTool } from './tools.js';
import { handleMcp } from './mcp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY = 25 * 1024 * 1024; // a CSV of a few 10k leads
const SESSION_MAX_MS = 30 * 24 * 60 * 60 * 1000; // sliding: counted from the last visit
const LOGIN_FAILS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

/** Reads KEY=VALUE lines of .env into process.env (values already set win). */
function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

export function createContext({ db, crypto, fetchImpl }) {
  const running = new Map();
  const importing = new Set();
  const ctx = {
    db, crypto,
    clientForKey: (key, provider = 'explee') => makeClient(provider, key, { fetchImpl }),
    client(accountId) {
      const row = db.prepare('SELECT key_enc, provider FROM accounts WHERE id=?').get(accountId);
      if (!row) throw Object.assign(new Error(`Llogaria ${accountId} nuk ekziston`), { status: 404 });
      return ctx.clientForKey(crypto.decrypt(row.key_enc), row.provider);
    },
    syncOne(accountId) {
      if (running.has(accountId)) return running.get(accountId);
      const account = db.prepare('SELECT * FROM accounts WHERE id=?').get(accountId);
      if (!account) return Promise.reject(new Error(`Llogaria ${accountId} nuk ekziston`));
      const p = syncFor(account.provider)(db, account, ctx.client(accountId)).finally(() => running.delete(accountId));
      running.set(accountId, p);
      return p;
    },
    async syncAll() {
      const out = {};
      for (const { id } of db.prepare('SELECT id FROM accounts').all()) out[id] = await ctx.syncOne(id).catch((e) => ({ errors: [e.message] }));
      return out;
    },
    startImport(importId, accountId) {
      if (importing.has(importId)) return;
      importing.add(importId);
      runImport(db, importId, ctx.client(accountId)).catch((e) => console.error('import', importId, e)).finally(() => importing.delete(importId));
    },
    resumeImports() {
      const marks = RESUMABLE.map(() => '?').join(',');
      for (const r of db.prepare(`SELECT id, account_id FROM imports WHERE status IN (${marks})`).all(...RESUMABLE)) ctx.startImport(r.id, r.account_id);
    },
  };
  return ctx;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Kerkesa shume e madhe'), { status: 413 });
    chunks.push(c);
  }
  try {
    return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('JSON i pavlefshem'), { status: 400 });
  }
}

function cookie(req, name) {
  const m = (req.headers.cookie ?? '').split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}

/**
 * Admin-code login. Sessions live in the DB (only a SHA-256 of the token), so a restart or
 * deploy keeps everyone logged in. Sliding: 30 days from the last visit.
 */
export function createAuth(adminCode, secureCookie, db) {
  const fails = new Map();
  const cookieAttrs = `Path=/; HttpOnly; SameSite=Strict${secureCookie ? '; Secure' : ''}`;
  const hash = (t) => createHash('sha256').update(String(t)).digest('hex');
  const touchEvery = 60 * 60 * 1000;
  return {
    valid(req) {
      const token = cookie(req, 'ep_session');
      if (!token) return false;
      const s = db.prepare('SELECT last_seen FROM sessions WHERE token_hash=?').get(hash(token));
      if (!s) return false;
      if (Date.now() - s.last_seen > SESSION_MAX_MS) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(token)); return false; }
      if (Date.now() - s.last_seen > touchEvery) db.prepare('UPDATE sessions SET last_seen=? WHERE token_hash=?').run(Date.now(), hash(token));
      return true;
    },
    login(ip, code) {
      const f = (fails.get(ip) ?? []).filter((t) => Date.now() - t < LOGIN_WINDOW_MS);
      if (f.length >= LOGIN_FAILS) return { status: 429, error: 'Shume tentativa, prit 15 minuta' };
      if (!safeEqual(String(code ?? ''), adminCode)) { fails.set(ip, [...f, Date.now()]); return { status: 401, error: 'Kodi gabim' }; }
      const token = randomBytes(32).toString('base64url');
      db.prepare('DELETE FROM sessions WHERE last_seen < ?').run(Date.now() - SESSION_MAX_MS);
      db.prepare('INSERT INTO sessions (token_hash, created_at, last_seen) VALUES (?,?,?)').run(hash(token), Date.now(), Date.now());
      return { status: 200, cookie: `ep_session=${token}; ${cookieAttrs}; Max-Age=${SESSION_MAX_MS / 1000}` };
    },
    logout(req) {
      const token = cookie(req, 'ep_session');
      if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(token));
      return `ep_session=; ${cookieAttrs}; Max-Age=0`;
    },
  };
}

function serveStatic(req, res) {
  const dist = path.join(ROOT, 'web', 'dist');
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = path.join(dist, path.normalize(urlPath));
  if (!file.startsWith(dist + path.sep) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  if (!existsSync(file)) return send(res, 503, 'UI nuk eshte ndertuar: npm run build');
  const immutable = file.includes(`${path.sep}assets${path.sep}`);
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
  return res.end(readFileSync(file));
}

export function createHandler({ ctx, auth, mcpToken, trustProxy }) {
  return async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    const { pathname } = new URL(req.url, 'http://x');
    const ip = trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() || req.socket.remoteAddress : req.socket.remoteAddress;
    try {
      if (pathname === '/healthz') return send(res, 200, { ok: true });
      if (pathname === '/mcp') {
        if (!safeEqual(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''), mcpToken)) return send(res, 401, { error: 'unauthorized' });
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' });
        const reply = await handleMcp(ctx, await readJson(req));
        return reply === null ? send(res, 202, '') : send(res, 200, reply);
      }
      if (pathname.startsWith('/api/')) return await api(req, res, pathname, ip);
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
      return send(res, 404, { error: 'not found' });
    } catch (error) {
      return send(res, error.status && error.status < 500 ? error.status : 500, { error: error.message });
    }
  };

  async function api(req, res, pathname, ip) {
    if (req.method !== 'POST' && pathname !== '/api/me') return send(res, 405, { error: 'POST only' });
    // JSON-only + SameSite=Strict cookie: a cross-site form post cannot reach the tools.
    if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'application/json' });
    if (pathname === '/api/login') {
      const r = auth.login(ip, (await readJson(req)).code);
      return send(res, r.status, r.error ? { error: r.error } : { ok: true }, r.cookie ? { 'set-cookie': r.cookie } : {});
    }
    if (pathname === '/api/logout') return send(res, 200, { ok: true }, { 'set-cookie': auth.logout(req) });
    if (!auth.valid(req)) return send(res, 401, { error: 'login' });
    if (pathname === '/api/me') return send(res, 200, { ok: true });
    const m = pathname.match(/^\/api\/tools\/([a-z_]+)$/);
    if (!m) return send(res, 404, { error: 'not found' });
    return send(res, 200, { result: (await callTool(ctx, m[1], await readJson(req))) ?? null });
  }
}

function main() {
  loadEnv(path.join(ROOT, '.env'));
  const env = process.env;
  for (const k of ['PANEL_ADMIN_CODE', 'PANEL_ENCRYPTION_KEY', 'PANEL_MCP_TOKEN']) {
    if (!env[k] || env[k].length < 16) throw new Error(`${k} mungon ose ka < 16 karaktere (shiko .env.example)`);
  }
  const db = openDb(path.resolve(ROOT, env.PANEL_DATA_DIR ?? 'data'));
  const ctx = createContext({ db, crypto: createCrypto(env.PANEL_ENCRYPTION_KEY) });
  const auth = createAuth(env.PANEL_ADMIN_CODE, env.COOKIE_SECURE === '1', db);
  const server = createServer(createHandler({ ctx, auth, mcpToken: env.PANEL_MCP_TOKEN, trustProxy: env.TRUST_PROXY === '1' }));
  const port = Number(env.PORT ?? 4180);
  const host = env.HOST ?? '127.0.0.1';
  server.listen(port, host, () => console.log(`explee-panel http://${host}:${port}`));

  const every = Number(env.SYNC_INTERVAL_MIN ?? 10) * 60 * 1000;
  // Each tick also resumes unfinished imports; the Idempotency-Key makes a re-submit return the same task.
  const tick = () => { ctx.resumeImports(); return ctx.syncAll(); };
  const tickLog = () => tick().then((r) => console.log(new Date().toISOString(), 'sync', JSON.stringify(r).slice(0, 500))).catch((e) => console.error('sync', e));
  setTimeout(tickLog, 5000);
  setInterval(tickLog, every);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
