/** CSV in the Explee BYOL shape: parse, validate, split into chunks. */
/** The fields Explee's import accepts. Any other CSV column is kept on the lead as `extra` (our own data). */
export const LEAD_FIELDS = ['email', 'first_name', 'last_name', 'company_domain', 'job_title', 'linkedin_url', 'company_name', 'client_ref'];
const REQUIRED = ['email', 'first_name', 'last_name', 'job_title'];
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i;

/** RFC 4180: quoted fields, "" escapes, CRLF or LF, comma or semicolon (Excel in Italian/Albanian locales). */
export function parseCsv(text) {
  const src = String(text).replace(/^﻿/, '');
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/**
 * Rows -> { leads, skipped }. Lowercases emails, drops duplicates, fills company_domain from the email.
 * `defaults` fill empty first_name / last_name / job_title (business lists rarely carry a person);
 * an empty last_name takes company_name first.
 */
export function toLeads(text, defaults = {}) {
  const [header, ...body] = parseCsv(text);
  if (!header) throw new Error('CSV bosh');
  const cols = header.map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const missing = REQUIRED.filter((f) => !cols.includes(f));
  if (missing.length > 0) throw new Error(`Mungojne kolonat: ${missing.join(', ')}`);
  const leads = [];
  const skipped = [];
  const seen = new Set();
  body.forEach((cells, i) => {
    const lead = {};
    for (const f of LEAD_FIELDS) {
      const at = cols.indexOf(f);
      lead[f] = at === -1 ? '' : String(cells[at] ?? '').trim();
    }
    lead.country = String(cells[cols.indexOf('country')] ?? '').trim().toUpperCase();
    lead.extra = {};
    cols.forEach((c, at) => {
      const v = String(cells[at] ?? '').trim();
      if (!LEAD_FIELDS.includes(c) && c !== 'country' && v !== '') lead.extra[c] = v;
    });
    lead.email = lead.email.toLowerCase();
    if (lead.last_name === '') lead.last_name = lead.company_name;
    for (const f of ['first_name', 'last_name', 'job_title']) if (lead[f] === '') lead[f] = String(defaults[f] ?? '').trim();
    if (lead.company_domain === '' && lead.email.includes('@')) lead.company_domain = lead.email.split('@')[1];
    const reason = !EMAIL_RE.test(lead.email) ? 'email i pavlefshem'
      : REQUIRED.find((f) => lead[f] === '') ? `mungon ${REQUIRED.find((f) => lead[f] === '')}`
        : seen.has(lead.email) ? 'email dublikate ne skedar' : null;
    if (reason) skipped.push({ line: i + 2, email: lead.email, reason });
    else { seen.add(lead.email); leads.push(lead); }
  });
  return { leads, skipped };
}

/** Index ranges for `parts` equal chunks, or chunks of `size`. */
export function splitRanges(total, { parts, size }) {
  const n = Number(size) > 0 ? Math.ceil(total / Number(size)) : Math.max(1, Math.min(total, Number(parts) || 1));
  const step = Number(size) > 0 ? Number(size) : Math.ceil(total / n);
  const out = [];
  for (let from = 0; from < total; from += step) out.push({ from, to: Math.min(total, from + step) });
  return out;
}

/** Leads -> CSV text (for download). */
export function toCsv(rows, cols) {
  const q = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n');
}
