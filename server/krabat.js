/**
 * Krabat (https://app.krabat.ai/docs/api). Nje "account" i Krabat = nje workspace me fushata.
 * Specifikimi publik nuk ka skema pergjigjesh, ndaj cdo fushe lexohet me alternativa dhe pa supozime
 * te forta (shiko komentet "SUPOZIM"). Nuk ka import lead-esh dhe nuk ka dergim pergjigjeje nga API.
 *   workspace -> projects, fushata te workspace -> campaigns (ose nje fushate sintetike per workspace-in),
 *   email-et e derguara + pergjigjet -> contacts (person_id = email), pergjigje pozitive -> hot_leads.
 */
import { tx } from './db.js';
import { mergeHotLeads } from './sync.js';
import { ACTIVE, clip, finishSync, first, later, listOf, lower, makeBearerClient, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const KRABAT_BASE = 'https://app.krabat.ai/api/v1';
export const API_BASE = KRABAT_BASE;
export const API_PATH = '/contract';
export const ACTION_DOC = 'start kerkon daily_budget_usd dhe vepron mbi workspace-in; stop = pause';
export const createClient = (key, opts) => makeBearerClient('Krabat', KRABAT_BASE, key, opts);

const MAX_PAGES = 20; // 50 email per faqe

/** SUPOZIM /contract: objekt me plan si tekst ose {name}, dhe emrin e kompanise ose te emailit diku ne rrenje. */
export async function verify(client) {
  const c = await client.get('/contract');
  const plan = typeof c?.plan === 'string' ? c.plan : first(c?.plan?.name, c?.plan_name);
  return { org_name: first(c?.organization?.name, c?.company?.name, c?.company_name, c?.name, c?.email) ?? 'Krabat', plan };
}

async function workspaces(client) {
  const out = [];
  for (let offset = 0, page = 0; page < MAX_PAGES; page += 1) {
    // SUPOZIM GET /accounts: lista ne `accounts` (ose `data`/`items`, ose vete array), limit<=100 + offset.
    const items = listOf(await client.get('/accounts', { limit: 100, offset }), 'accounts', 'data', 'items');
    out.push(...items);
    if (items.length < 100) break;
    offset += items.length;
  }
  return out;
}

/** SUPOZIM: rreshtat e results per fushate jane te listuar si `campaigns` me `campaign_id`/`id`; totali ne `total`/`totals`. */
function resultsByCampaign(results) {
  const map = new Map();
  for (const r of listOf(results?.campaigns ?? results?.per_campaign, 'campaigns')) map.set(String(first(r.campaign_id, r.id)), r);
  return { map, total: first(results?.total, results?.totals, results) ?? {} };
}

const sends = (r) => num(first(r?.sends, r?.sent, r?.emails_sent)) ?? 0;
const replies = (r) => num(first(r?.replies, r?.total_replies)) ?? 0;
const positive = (r) => num(first(r?.positive, r?.positive_replies)) ?? 0;

function campaignRows(ws, detail, results) {
  const projectId = stableId(ws.id);
  const budget = num(first(detail.daily_budget_usd, detail.budget?.daily_usd, detail.daily_budget, ws.daily_budget_usd));
  const status = first(detail.status, ws.status);
  const mk = (raw, key, name, r) => ({
    id: stableId(`${ws.id}/${key}`), project_id: projectId, name, status: first(raw.status, status), raw: { ...raw, workspace_id: ws.id, campaign_id: key === '_' ? null : key },
    analytics: { emails_sent: sends(r), total_replies: replies(r), hot_leads: positive(r), spend_usd: num(first(r?.spend_usd, r?.cost_usd)), daily_budget_usd: budget },
    live_status: { label: first(raw.status, status), detail: null, sending_now: ACTIVE.test(String(first(raw.status, status) ?? '')) && (budget === null || budget > 0), allowed_actions: ['start', 'stop'] },
  });
  const camps = listOf(detail?.campaigns, 'campaigns');
  const { map, total } = results;
  if (camps.length === 0) return [mk(detail, '_', first(ws.company, ws.name, ws.website, ws.id), total)];
  return camps.map((c) => mk(c, String(c.id), first(c.name, c.id), map.get(String(c.id)) ?? (camps.length === 1 ? total : null)));
}

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 0, campaigns: 0, contacts: 0, hot: 0 };
  try {
    const contract = await client.get('/contract').catch(() => null);
    if (contract) db.prepare('UPDATE accounts SET billing=? WHERE id=?').run(JSON.stringify(contract), account.id);
    const hot = [];
    const pending = [];
    for (const item of await workspaces(client)) {
      const id = String(item.id);
      const detail = { ...item, ...(await client.get(`/accounts/${encodeURIComponent(id)}`).catch((e) => { errors.push(`workspace ${id}: ${e.message}`); return {}; })) };
      const results = resultsByCampaign(await client.get(`/accounts/${encodeURIComponent(id)}/results`).catch((e) => { errors.push(`results ${id}: ${e.message}`); return {}; }));
      const rows = campaignRows(item, detail, results);
      const byKey = new Map(rows.map((r) => [r.raw.campaign_id === null ? '_' : String(r.raw.campaign_id), r]));
      const pick = (cid) => byKey.get(cid === null ? '_' : String(cid)) ?? rows[0];
      const contacts = new Map();
      const slot = (row, email) => {
        const k = `${row.id}|${email}`;
        if (!contacts.has(k)) contacts.set(k, { campaign: row.id, email, name: null, subject: null, sent: 0, sentAt: null, replies: 0, replyAt: null, answered: true, intent: null });
        return contacts.get(k);
      };
      // SUPOZIM messages: lista ne `messages`, cdo element ka email-in e marresit, subject, kohen e dergimit, opsionalisht campaign_id.
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const ms = listOf(await client.get(`/accounts/${encodeURIComponent(id)}/messages`, { status: 'sent', page }).catch((e) => { errors.push(`messages ${id}: ${e.message}`); return []; }), 'messages', 'data', 'items');
        for (const m of ms) {
          const email = lower(first(m.to, m.email, m.recipient, m.lead_email, m.to_email));
          if (!email) continue;
          const c = slot(pick(first(m.campaign_id, m.campaign?.id)), email);
          const at = first(m.sent_at, m.at, m.created_at);
          c.sent += 1;
          c.name = c.name ?? first(m.name, m.lead_name, m.to_name);
          if (c.sentAt === null || (at !== null && at >= c.sentAt)) { c.sentAt = later(c.sentAt, at); c.subject = first(m.subject, c.subject); }
        }
        if (ms.length < 50) break;
      }
      // SUPOZIM replies: lista ne `replies`; email-i i derguesit, text, sentiment ("positive"...), koha, dhe pergjigja jone ne answer/our_answer/response.
      // shortcut: lexon te gjitha pergjigjet cdo sync; kalo ne `since` kur te ndodhe me shume se disa mije.
      for (const r of listOf(await client.get(`/accounts/${encodeURIComponent(id)}/replies`).catch((e) => { errors.push(`replies ${id}: ${e.message}`); return []; }), 'replies', 'data', 'items')) {
        const email = lower(first(r.email, r.from, r.lead_email, r.from_email));
        if (!email) continue;
        const c = slot(pick(first(r.campaign_id, r.campaign?.id)), email);
        const at = first(r.received_at, r.at, r.created_at);
        const sentiment = first(r.sentiment, r.classification);
        c.replies += 1;
        c.name = c.name ?? first(r.name, r.lead_name, r.from_name);
        if (c.replyAt === null || (at !== null && at >= c.replyAt)) {
          c.replyAt = later(c.replyAt, at);
          c.answered = Boolean(first(r.answer, r.our_answer, r.response, r.answered_at));
          c.intent = sentiment;
          c.subject = first(c.subject, r.subject);
        }
        if (/^(pos|interested|meeting)/i.test(String(sentiment ?? ''))) {
          hot.push({ person_id: email, campaign_id: pick(first(r.campaign_id, r.campaign?.id)).id, became_hot_at: at, replied_at: at, name: first(r.name, r.lead_name), email, why_hot: clip(r.text ?? r.body), raw: r });
        }
      }
      pending.push({ ws: item, detail, rows, contacts: [...contacts.values()] });
    }
    tx(db, () => {
      const up = db.prepare(`INSERT INTO contacts (account_id,campaign_id,person_id,email,name,latest_subject,latest_intent,sent_count,reply_count,latest_sent_at,latest_reply_at,needs_reply,lead_status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET email=excluded.email, name=COALESCE(excluded.name,name), latest_subject=excluded.latest_subject,
        latest_intent=excluded.latest_intent, sent_count=excluded.sent_count, reply_count=excluded.reply_count, latest_sent_at=excluded.latest_sent_at,
        latest_reply_at=excluded.latest_reply_at, needs_reply=excluded.needs_reply, lead_status=excluded.lead_status`);
      for (const p of pending) {
        saveProject(db, account.id, stableId(p.ws.id), first(p.detail.website, p.detail.domain, p.detail.company?.website), p.detail);
        summary.projects += 1;
        for (const r of p.rows) { saveCampaign(db, account.id, r); summary.campaigns += 1; }
        for (const c of p.contacts) {
          up.run(account.id, c.campaign, c.email, c.email, c.name, c.subject, c.intent, c.sent, c.replies, c.sentAt, c.replyAt, c.replies > 0 && !c.answered ? 1 : 0, c.intent);
          summary.contacts += 1;
        }
      }
    });
    mergeHotLeads(db, account.id, hot);
    summary.hot = hot.length;
  } catch (error) {
    errors.push(error.message);
  }
  finishSync(db, account, errors);
  return { ...summary, errors };
}

/** Krabat nis/ndalon nga workspace-i, jo nga nje fushate: start ka nevoje buxhet ditor (+ karte te lidhur), stop = pause. */
export async function campaignAction(client, raw, action, { daily_budget_usd } = {}) {
  const ws = encodeURIComponent(raw.workspace_id);
  if (action === 'start') {
    if (num(daily_budget_usd) === null) throw Object.assign(new Error('Krabat: start kerkon daily_budget_usd (buxhet ditor ne USD)'), { status: 400 });
    return client.post(`/accounts/${ws}/start`, { daily_budget_usd: num(daily_budget_usd) });
  }
  if (action === 'stop') return client.post(`/accounts/${ws}/pause`);
  throw Object.assign(new Error(`Krabat nuk mbeshtet "${action}" (vetem start dhe stop)`), { status: 400 });
}

/** Biseda live: pergjigjet e personit + email-et e derguara atij (filtruar nga workspace-i). */
export async function getThread(client, raw, personId) {
  const ws = encodeURIComponent(raw.workspace_id);
  const email = String(personId).toLowerCase();
  const has = (m) => [m.to, m.email, m.recipient, m.lead_email, m.from, m.from_email].some((v) => lower(v) === email);
  const repliesList = listOf(await client.get(`/accounts/${ws}/replies`), 'replies', 'data', 'items').filter(has);
  const sent = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const ms = listOf(await client.get(`/accounts/${ws}/messages`, { status: 'sent', page }), 'messages', 'data', 'items');
    sent.push(...ms.filter(has));
    if (ms.length < 50) break;
  }
  return { person_id: email, sent, replies: repliesList };
}

export function reply() {
  throw Object.assign(new Error('Krabat nuk ka API per pergjigje: pergjigju te app.krabat.ai'), { status: 400 });
}

