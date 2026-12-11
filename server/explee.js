/** Thin Explee Public API client. The base URL is fixed: a key is only ever sent to api.explee.com. */
export const EXPLEE_BASE = 'https://api.explee.com/public/api/v1';

export class ExpleeError extends Error {
  constructor(status, body) {
    super(`Explee ${status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`.slice(0, 1500));
    this.status = status;
    this.body = body;
  }
}

/** Rejects anything that could leave the pinned base (absolute URLs, '..', '//'). */
export function checkPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//') || p.includes('..') || /[\s#]/.test(p)) {
    throw new Error(`Path i pavlefshem: ${p}`);
  }
  return p;
}

export function createClient(apiKey, { fetchImpl = fetch, timeoutMs = 90_000 } = {}) {
  async function request(method, p, { query, body, headers } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const url = `${EXPLEE_BASE}${checkPath(p)}${qs.size > 0 ? `?${qs}` : ''}`;
    const res = await fetchImpl(url, {
      method,
      headers: { 'X-API-Key': apiKey, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = text;
    try { data = text === '' ? null : JSON.parse(text); } catch { /* keep text */ }
    if (!res.ok) throw new ExpleeError(res.status, data);
    return data;
  }
  return {
    request,
    get: (p, query) => request('GET', p, { query }),
    post: (p, body, headers) => request('POST', p, { body: body ?? {}, headers }),
  };
}
