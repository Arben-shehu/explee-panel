/** Every panel action is POST /api/tools/:name (the same tools Claude sees over MCP). */
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) window.dispatchEvent(new Event('ep-logout'));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

export const tool = async (name, args) => (await post(`/api/tools/${name}`, args)).result;
export const login = (code) => post('/api/login', { code });
export const logout = () => post('/api/logout');
export const me = async () => (await fetch('/api/me')).ok;

export function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

export const fmtDate = (v) => (v ? new Date(v).toLocaleString('sq-AL', { dateStyle: 'short', timeStyle: 'short' }) : '');
