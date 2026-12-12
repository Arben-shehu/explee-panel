/**
 * Pjese te perbashketa per ofruesit e tjere (Krabat, distribute.you): klient HTTP me Bearer dhe
 * base te fiksuar, ID stabile numerike, dhe leximi i pergjigjeve pa supozime te forta.
 */
import { createHash } from 'node:crypto';
import { checkPath } from './explee.js';
import { nowIso } from './db.js';

export class VendorError extends Error {
  constructor(vendor, status, body) {
    super(`${vendor} ${status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`.slice(0, 1500));
    this.status = status;
    this.body = body;
  }
}

/** Klient i hollë: celesi dergohet vetem te `base`, rruga kontrollohet me checkPath. */
export function makeBearerClient(vendor, base, apiKey, { fetchImpl = fetch, timeoutMs = 90_000 } = {}) {
  async function request(method, p, { query, body, headers } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const url = `${base}${checkPath(p)}${qs.size > 0 ? `?${qs}` : ''}`;
    const res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = text;
    try { data = text === '' ? null : JSON.parse(text); } catch { /* mbaj tekstin */ }
    if (!res.ok) throw new VendorError(vendor, res.status, data);
    return data;
  }
  return {
    request,
    get: (p, query) => request('GET', p, { query }),
    post: (p, body, headers) => request('POST', p, { body: body ?? {}, headers }),
  };
}

/** Tabelat kane ID te plota; ofruesit perdorin tekst. ID numerike stabile (48 bit), origjinali mbetet te `raw`. */
export function stableId(s) {
  return Number(`0x${createHash('sha256').update(String(s)).digest('hex').slice(0, 12)}`);
}

/** Nje liste nga nje pergjigje qe mund te jete vete lista ose nje objekt me nje nga celesat. */
export function listOf(data, ...keys) {
  if (Array.isArray(data)) return data;
  for (const k of keys) if (Array.isArray(data?.[k])) return data[k];
  return [];
}

export const num = (v) => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n; };
export const first = (...vs) => vs.find((v) => v !== undefined && v !== null && v !== '') ?? null;
export const lower = (e) => (typeof e === 'string' && e.includes('@') ? e.trim().toLowerCase() : null);
export const later = (a, b) => (a === null || (b !== null && b > a) ? b : a);

/** Fusha e tekstit te nje email/pergjigje, e prere. */
export const clip = (t, n = 300) => (typeof t === 'string' ? t.replace(/\s+/g, ' ').trim().slice(0, n) : null);

export function saveProject(db, accountId, id, domain, raw) {
  db.prepare('INSERT INTO projects (account_id,id,domain,raw) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET domain=excluded.domain, raw=excluded.raw')
    .run(accountId, id, domain ?? null, JSON.stringify(raw));
}

export function saveCampaign(db, accountId, c) {
  db.prepare(`INSERT INTO campaigns (account_id,id,project_id,name,status,raw,analytics,live_status,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT DO UPDATE SET project_id=excluded.project_id, name=excluded.name, status=excluded.status, raw=excluded.raw,
    analytics=COALESCE(excluded.analytics, analytics), live_status=COALESCE(excluded.live_status, live_status), updated_at=excluded.updated_at`)
    .run(accountId, c.id, c.project_id ?? null, c.name ?? null, c.status ?? null, JSON.stringify(c.raw), c.analytics ? JSON.stringify(c.analytics) : null,
      c.live_status ? JSON.stringify(c.live_status) : null, nowIso());
}

export function finishSync(db, account, errors) {
  db.prepare('UPDATE accounts SET last_sync_at=?, last_sync_error=? WHERE id=?').run(nowIso(), errors.length > 0 ? errors.join(' | ').slice(0, 2000) : null, account.id);
}

export const ACTIVE = /^(active|running|sending|started|outreach|live|in_progress)$/i;

/** Rreshti i fushates qe tools.js duhet per veprime: raw i vendorit, me ID-te origjinale. */
export function campaignRaw(db, accountId, campaignId) {
  const r = db.prepare('SELECT raw, project_id FROM campaigns WHERE account_id=? AND id=?').get(accountId, campaignId);
  if (!r) throw Object.assign(new Error(`Fushata ${campaignId} nuk ekziston ne kete llogari`), { status: 404 });
  return JSON.parse(r.raw);
}
