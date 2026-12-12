/**
 * distribute.you (https://api.distribute.you). Shume pergjigje jane "te zoteruara" nga sherbime te tjera
 * dhe pa skeme te forte, ndaj leximi eshte pa supozime te forta (shiko "SUPOZIM").
 *   brand -> projects, campaign -> campaigns (+ /stats), /v1/email-sequences -> contacts (person_id = email),
 *   /v1/conversations/index -> pergjigjet e kontakteve, /v1/leads me status pozitiv -> hot_leads.
 * Import lead-esh nuk behet ende.
 */
import { tx, nowIso } from './db.js';
import { mergeHotLeads } from './sync.js';
import { ACTIVE, clip, finishSync, first, later, listOf, lower, makeBearerClient, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const DISTRIBUTE_BASE = 'https://api.distribute.you';
export const API_BASE = DISTRIBUTE_BASE;
export const API_PATH = '/v1/me';
export const createClient = (key, opts) => makeBearerClient('distribute.you', DISTRIBUTE_BASE, key, opts);

const CHECK_PER_SYNC = 100; // bisedat e lexuara per sync (nje thirrje secila)
const POSITIVE = /interest|meeting|positive|qualified|won|booked/i;

/** GET /v1/me: organization.name (ose organizations[0]), keyScope si "plan". */
export async function verify(client) {
  const me = await client.get('/v1/me');
  return { org_name: first(me?.organization?.name, me?.organizations?.[0]?.name, me?.user?.email) ?? 'distribute.you', plan: first(me?.keyScope, me?.authType) };
}

function brandsOf(me) {
  const all = [...listOf(me?.brands), ...listOf(me?.organizations).flatMap((o) => listOf(o?.brands))];
  return [...new Map(all.filter((b) => b?.id).map((b) => [b.id, b])).values()];
}

function analyticsOf(c, stats) {
  const r = stats?.recipientStats ?? {};
  const h = stats?.headline ?? {};
  const rep = (num(r.repliesPositive) ?? 0) + (num(r.repliesNegative) ?? 0) + (num(r.repliesNeutral) ?? 0);
  return {
    emails_sent: num(first(r.sent, h.sent, stats?.emailStats?.sent)) ?? 0, total_replies: rep, hot_leads: num(first(r.repliesPositive, h.positiveReplies)) ?? 0,
    spend_usd: num(first(stats?.totalCostUsd, num(h.costInUsdCents) === null ? null : num(h.costInUsdCents) / 100)), daily_budget_usd: num(c.maxBudgetDailyUsd),
    leads_pool_pending: num(stats?.leadsBuffered), leads_pool_used: num(stats?.leadsContacted),
  };
}

async function allSequences(client, brandId) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < 100; i += 1) {
    const page = await client.get('/v1/email-sequences', { brandId, limit: 200, cursor });
    out.push(...listOf(page, 'sequences'));
    cursor = page?.nextCursor ?? null;
    if (!cursor) break;
  }
  return out;
}

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 0, campaigns: 0, contacts: 0, hot: 0, checked: 0 };
  try {
    const me = await client.get('/v1/me');
    const brands = brandsOf(me);
    tx(db, () => { for (const b of brands) saveProject(db, account.id, stableId(b.id), b.domain, b); });
    summary.projects = brands.length;
    const campaigns = listOf(await client.get('/v1/campaigns'), 'campaigns');
    const live = campaigns.filter((c) => !/^(archived|deleted)$/i.test(String(c.status ?? '')));
    const rows = [];
    for (const c of campaigns) {
      let stats = null;
      if (live.includes(c)) stats = await client.get(`/v1/campaigns/${encodeURIComponent(c.id)}/stats`).catch((e) => { errors.push(`campaign ${c.id}: ${e.message}`); return null; });
      rows.push({ c, stats });
    }
    tx(db, () => {
      for (const { c, stats } of rows) {
        saveCampaign(db, account.id, {
          id: stableId(c.id), project_id: c.brandIds?.[0] ? stableId(c.brandIds[0]) : null, name: c.name, status: c.status, raw: c,
          analytics: stats ? analyticsOf(c, stats) : null,
          live_status: { label: c.status ?? null, detail: c.nextRunAt ? `Run i radhes: ${c.nextRunAt}` : null, sending_now: ACTIVE.test(String(c.status ?? '')), allowed_actions: ['start', 'stop'] },
        });
      }
    });
    summary.campaigns = campaigns.length;
    const known = new Set(campaigns.map((c) => c.id));
    const up = db.prepare(`INSERT INTO contacts (account_id,campaign_id,person_id,email,name,latest_sent_at,sent_count,reply_count,needs_reply)
      VALUES (?,?,?,?,?,?,?,0,0) ON CONFLICT DO UPDATE SET email=excluded.email, sent_count=excluded.sent_count, latest_sent_at=excluded.latest_sent_at`);
    for (const b of brands) {
      const seqs = await allSequences(client, b.id).catch((e) => { errors.push(`sequences ${b.id}: ${e.message}`); return []; });
      tx(db, () => {
        for (const s of seqs) {
          const email = lower(s.leadEmail);
          if (!email || !s.campaignId || !known.has(s.campaignId)) continue;
          const steps = listOf(s.steps).filter((x) => x.status === 'sent');
          up.run(account.id, stableId(s.campaignId), email, email, null, steps.reduce((t, x) => later(t, x.sentAt ?? null), null), steps.length);
          summary.contacts += 1;
        }
      });
    }
    summary.checked = await checkConversations(db, client, account.id, rows, errors);
    summary.hot = await syncHot(db, client, account.id, rows, errors);
  } catch (error) {
    errors.push(error.message);
  }
  finishSync(db, account, errors);
  return { ...summary, errors };
}

/** Bisedat e kontakteve te fushatave qe kane pergjigje: pergjigje, kohe, nese pret pergjigjen tone. Me te vjetrit e kontrolluar se pari. */
async function checkConversations(db, client, accountId, rows, errors) {
  const withReplies = rows.filter((r) => r.stats && analyticsOf(r.c, r.stats).total_replies > 0).map((r) => r.c);
  if (withReplies.length === 0) return 0;
  const ids = withReplies.map((c) => stableId(c.id));
  const todo = db.prepare(`SELECT campaign_id, person_id FROM contacts WHERE account_id=? AND campaign_id IN (${ids.map(() => '?').join(',')})
    ORDER BY lead_checked_at IS NOT NULL, lead_checked_at LIMIT ?`).all(accountId, ...ids, CHECK_PER_SYNC);
  const origin = new Map(withReplies.map((c) => [stableId(c.id), c.id]));
  const set = db.prepare('UPDATE contacts SET reply_count=?, latest_reply_at=?, needs_reply=?, latest_subject=COALESCE(?,latest_subject), lead_checked_at=? WHERE account_id=? AND campaign_id=? AND person_id=?');
  for (const t of todo) {
    try {
      const conv = (await client.get('/v1/conversations/index', { email: t.person_id, campaign_id: origin.get(t.campaign_id) }))?.conversation ?? {};
      const inbound = num(conv.inboundCount) ?? 0;
      const lastIn = first(conv.lastInboundAt);
      const lastOut = first(conv.lastOutboundAt);
      set.run(inbound, lastIn, inbound > 0 && lastIn !== null && (lastOut === null || lastIn > lastOut) ? 1 : 0, first(listOf(conv.messages)[0]?.subject), nowIso(), accountId, t.campaign_id, t.person_id);
    } catch (error) {
      errors.push(`biseda ${t.person_id}: ${error.message}`);
    }
  }
  return todo.length;
}

/** SUPOZIM /v1/leads: elementet jane {lead:{...}} (ose vete lead); statusi ne status/leadStatus/funnelStatus. Pa statusin pozitiv te dukshem nuk merret asgje. */
async function syncHot(db, client, accountId, rows, errors) {
  const out = [];
  for (const { c, stats } of rows) {
    if (!stats || (num(first(stats.recipientStats?.repliesPositive, stats.headline?.positiveReplies)) ?? 0) === 0) continue;
    try {
      for (const item of listOf(await client.get('/v1/leads', { campaignId: c.id, limit: 200 }), 'leads')) {
        const l = item.lead ?? item;
        const status = first(item.status, l.status, item.leadStatus, l.leadStatus, item.funnelStatus, l.funnelStatus);
        const email = lower(first(l.email, item.email, l.leadEmail));
        if (!email || !POSITIVE.test(String(status ?? ''))) continue;
        const at = first(item.updatedAt, l.updatedAt, item.repliedAt, l.repliedAt);
        out.push({ person_id: email, campaign_id: stableId(c.id), became_hot_at: at, replied_at: at, email, why_hot: String(status),
          name: [first(l.firstName, l.first_name), first(l.lastName, l.last_name)].filter(Boolean).join(' ') || null, job_title: first(l.title, l.jobTitle),
          company_name: first(l.company, l.companyName, l.organizationName), company_domain: first(l.organizationDomain, l.companyDomain), phone: first(l.phone), note: clip(first(item.note, l.note)), raw: item });
      }
    } catch (error) {
      errors.push(`leads ${c.id}: ${error.message}`);
    }
  }
  mergeHotLeads(db, accountId, out);
  return out.length;
}

export async function campaignAction(client, raw, action) {
  const id = encodeURIComponent(raw.id);
  if (action === 'stop') return client.post(`/v1/campaigns/${id}/stop`);
  if (action === 'start') return client.request('PATCH', `/v1/brand-campaigns/${id}`, { body: { status: 'activate' } });
  throw Object.assign(new Error(`distribute.you nuk mbeshtet "${action}" (vetem start dhe stop)`), { status: 400 });
}

export const getThread = (client, raw, personId) => client.get('/v1/conversations', { campaign_id: raw.id, email: String(personId).toLowerCase() });

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** POST /v1/replies: i pergjigjet ne te njejten teme; campaign_id e shmang 409 ambiguous_thread. Teksti behet HTML i thjeshte. */
export function reply(client, raw, personId, bodyText) {
  const body_html = String(bodyText).split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  return client.post('/v1/replies', { campaign_id: raw.id, email: String(personId).toLowerCase(), body_html, sent_by: 'human' });
}
