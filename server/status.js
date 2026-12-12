/**
 * Lead status, kept by us for every lead (also the ones that never replied, also the ones we
 * call ourselves). When the lead has replied, the status also goes to Explee's own picker,
 * so the Explee inbox and HubSpot see it; "contacted" there means "we answered outside Explee".
 */
import { nowIso } from './db.js';
import { providerOf } from './providers.js';

/** Our statuses; `explee` = the Explee status it maps to (null = only in the panel). */
export const STATUSES = {
  new: { label: 'E re', explee: null },
  contacted: { label: 'Kontaktuar nga ne', explee: null },
  interested: { label: 'I interesuar', explee: 'Hot' },
  demo: { label: 'Demo', explee: 'Demo' },
  won: { label: 'Klient', explee: 'Won' },
  lost: { label: 'Humbur', explee: 'Lost' },
  unqualified: { label: 'Jo per ne', explee: 'Unqualified' },
};
const FROM_EXPLEE = Object.fromEntries(Object.entries(STATUSES).filter(([, v]) => v.explee).map(([k, v]) => [v.explee.toLowerCase(), k]));

export const leadKey = (email, personId) => (email ? String(email).toLowerCase() : `person:${personId}`);

/** Map lead_key -> our status row. */
export function statusMap(db) {
  return new Map(db.prepare('SELECT * FROM lead_status').all().map((r) => [r.lead_key, r]));
}

/** The status to show: ours if set, else Explee's (Hot/Demo/... from the inbox sync). */
export function effectiveStatus(ours, expleeStatus) {
  if (ours?.status) return ours.status;
  return expleeStatus ? (FROM_EXPLEE[String(expleeStatus).toLowerCase()] ?? String(expleeStatus)) : null;
}

const str = { type: 'string' };
const int = { type: 'integer' };

export const STATUS_TOOLS = {
  lead_statuses: {
    description: 'Lista e statuseve te lead-eve qe perdor paneli (dhe me cilin status te Explee lidhen).',
    input: {},
    run: () => Object.entries(STATUSES).map(([id, v]) => ({ id, ...v })),
  },
  set_lead_status: {
    description: `Vendos statusin dhe/ose shenimin e nje lead-i: ${Object.keys(STATUSES).join(', ')} (ose null per ta hequr). Jep email (lead-i yne) dhe/ose account_id+campaign_id+person_id (kontakti ne Explee). Kur lead-i eshte pergjigjur, statusi dergohet edhe te Explee; "contacted" atje = "u pergjigjem jashte Explee".`,
    input: { email: str, account_id: int, campaign_id: int, person_id: str, status: { type: ['string', 'null'] }, note: str },
    run: async (ctx, a) => {
      if (a.status !== undefined && a.status !== null && !STATUSES[a.status]) throw Object.assign(new Error(`Status i panjohur: ${a.status}`), { status: 400 });
      if (!a.email && !a.person_id) throw Object.assign(new Error('Jep email ose person_id'), { status: 400 });
      const key = leadKey(a.email, a.person_id);
      const prev = ctx.db.prepare('SELECT * FROM lead_status WHERE lead_key=?').get(key);
      const next = { status: a.status === undefined ? prev?.status ?? null : a.status, note: a.note === undefined ? prev?.note ?? null : a.note };
      let synced = prev?.explee_synced ?? null;
      if (a.account_id && a.campaign_id && a.person_id) synced = await pushToExplee(ctx, a, next, a.status !== undefined, a.note !== undefined);
      ctx.db.prepare(`INSERT INTO lead_status (lead_key,email,account_id,campaign_id,person_id,status,note,explee_synced,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT DO UPDATE SET email=COALESCE(excluded.email,email), account_id=COALESCE(excluded.account_id,account_id), campaign_id=COALESCE(excluded.campaign_id,campaign_id),
        person_id=COALESCE(excluded.person_id,person_id), status=excluded.status, note=excluded.note, explee_synced=excluded.explee_synced, updated_at=excluded.updated_at`)
        .run(key, a.email ? String(a.email).toLowerCase() : null, a.account_id ?? null, a.campaign_id ?? null, a.person_id ?? null, next.status, next.note, synced, nowIso());
      return { lead_key: key, ...next, explee: synced };
    },
  },
};

/** Best effort: Explee refuses a status before the lead replies (409); we keep ours anyway. */
async function pushToExplee(ctx, a, next, statusChanged, noteChanged) {
  if (providerOf(ctx.db, a.account_id) !== 'explee') return 'vetem ne panel (ofrues pa statuse)';
  const client = ctx.client(a.account_id);
  const base = `/autogtm/campaigns/${a.campaign_id}/inbox/${encodeURIComponent(a.person_id)}`;
  const done = [];
  if (noteChanged) await client.post(`${base}/note`, { note: next.note || null }).then(() => done.push('note'), (e) => done.push(`note: ${e.status ?? e.message}`));
  if (statusChanged) {
    const target = next.status ? STATUSES[next.status].explee : null;
    if (target || next.status === null) {
      await client.post(`${base}/status`, { status: target }).then(() => done.push(`status ${target}`),
        (e) => done.push(e.status === 409 ? 'status vetem ne panel (lead-i s\'eshte pergjigjur)' : `status: ${e.status ?? e.message}`));
    } else if (next.status === 'contacted') {
      await client.post(`${base}/mark-replied`).then(() => done.push('mark-replied'), (e) => done.push(e.status === 409 || e.status === 400 ? 'vetem ne panel' : `mark-replied: ${e.status ?? e.message}`));
    }
  }
  return done.join(', ') || null;
}
