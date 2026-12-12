/**
 * Instantly (https://api.instantly.ai/api/v2, OpenAPI 3.1 https://api.instantly.ai/openapi/api_v2.json). Nje "account" = nje API key
 * Instantly (Bearer, me scopes). Instantly dergon nga mailboxet qe menaxhon vete ("done-for-you") DHE shkruan vetem ate qe i japim ne:
 * ne dergojme `sequence` (subject/body per hap); biseden e marrim ne kur lead-i pergjigjet.
 *   fushate -> campaigns (id i panelit = stableId(campaignId), origjinali te raw.campaign_id),
 *   leads te kontaktuar -> contacts (person_id = email), lt_interest_status pozitiv (1..4) -> hot_leads.
 * Instantly nuk ka projekte: nje projekt sintetik per llogari mban fushatat.
 * Format i sakte nga spec-u (200 pergjigje); vendet ku spec-u nuk e thote jane shenuar SUPOZIM.
 */
import { tx } from './db.js';
import { mergeHotLeads } from './sync.js';
import { ACTIVE, clip, finishSync, first, later, listOf, lower, makeBearerClient, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const INSTANTLY_BASE = 'https://api.instantly.ai/api/v2';
export const createClient = (key, opts) => makeBearerClient('Instantly', INSTANTLY_BASE, key, opts);

/** ID i projektit sintetik (Instantly nuk ka projekte). */
export const INSTANTLY_PROJECT = stableId('instantly/account');
const MAX_PAGES = 50; // 100 per faqe
const MAX_EMAIL_PAGES = 3; // GET /emails ka limit 20 kerkesa ne minute
export const MAX_BATCH = 1000; // POST /leads/add pranon deri 1000 lead

/** Status i fushates (campaign.status): 0 draft, 1 active, 2 paused, 3 completed, 4 running subsequences, -99/-1/-2 probleme. */
const STATUS = { 0: 'draft', 1: 'active', 2: 'paused', 3: 'completed', 4: 'running_subsequences', '-99': 'account_suspended', '-1': 'accounts_unhealthy', '-2': 'bounce_protect' };
const statusLabel = (s) => (num(s) === null ? (first(s) ?? null) : (STATUS[String(num(s))] ?? `status_${num(s)}`));

/** lt_interest_status: numrat fiks te spec-ut; cdo numer tjeter eshte etikete e personalizuar. */
const INTEREST = { 0: 'out_of_office', 1: 'interested', 2: 'meeting_booked', 3: 'meeting_completed', 4: 'won', '-1': 'not_interested', '-2': 'wrong_person', '-3': 'lost', '-4': 'no_show' };
const interestName = (v) => (num(v) === null ? null : (INTEREST[String(num(v))] ?? `custom_${num(v)}`));
const POSITIVE = new Set([1, 2, 3, 4]);
/** Pergjigje qe nuk kerkojne pergjigjen tone: jashte zyres, jo i interesuar, person i gabuar, humbur. */
const NO_REPLY_NEEDED = new Set([0, -1, -2, -3]);

const iso = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };

/** GET /workspaces/current (emri) + GET /workspace-billing/plan-details (plani; scope workspace_billing:read, opsional). */
export async function verify(client) {
  const w = await client.get('/workspaces/current');
  const plan = await client.get('/workspace-billing/plan-details').catch(() => null);
  const planName = first(plan?.subscriptions?.outreach?.plan_name, plan?.subscriptions?.outreach?.product_id, w?.plan_id);
  return { org_name: first(w?.name, plan?.organization_name) ?? 'Instantly', plan: planName };
}

/** GET me kursor: starting_after = next_starting_after. */
async function pages(client, path, query, key = 'items') {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await client.get(path, { ...query, limit: 100, starting_after: cursor });
    out.push(...listOf(data, key));
    cursor = first(data?.next_starting_after);
    if (cursor === null) break;
  }
  return out;
}

/** POST /leads/list (kerkesa e plote ne trup); i njejti kursor, ne trup. */
async function leadPages(client, body) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await client.post('/leads/list', { ...body, limit: 100, ...(cursor ? { starting_after: cursor } : {}) });
    out.push(...listOf(data, 'items'));
    cursor = first(data?.next_starting_after);
    if (cursor === null) break;
  }
  return out;
}

function allowedActions(status) {
  const s = num(status);
  if (s === 1 || s === 4) return ['stop'];
  if (s === 0 || s === 2) return ['start'];
  return [];
}

/** Emailet e marra (pergjigjet) te nje fushate, me te rejat se pari. SUPOZIM: email_type=received; filtri i sigurt behet edhe ketu (ue_type 2 = received). */
const isReceived = (e) => (num(e?.ue_type) !== null ? num(e.ue_type) === 2 : lower(e?.from_address_email) !== lower(e?.eaccount));

async function receivedEmails(client, query) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_EMAIL_PAGES; page += 1) {
    const data = await client.get('/emails', { ...query, email_type: 'received', sort_order: 'desc', limit: 100, preview_only: true, starting_after: cursor });
    out.push(...listOf(data, 'items').filter(isReceived));
    cursor = first(data?.next_starting_after);
    if (cursor === null) break;
  }
  return out;
}

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 1, campaigns: 0, contacts: 0, hot: 0 };
  try {
    const ws = await client.get('/workspaces/current').catch((e) => { errors.push(`workspace: ${e.message}`); return null; });
    const plan = await client.get('/workspace-billing/plan-details').catch(() => null);
    if (ws) db.prepare('UPDATE accounts SET billing=? WHERE id=?').run(JSON.stringify({ workspace: { id: ws.id, name: ws.name, plan_id: ws.plan_id }, plan: plan?.subscriptions ?? null }), account.id);
    const list = await pages(client, '/campaigns', {});
    // GET /campaigns/analytics pa id = te gjitha fushatat ne nje thirrje (nje rresht per campaign_id).
    const stats = new Map(listOf(await client.get('/campaigns/analytics').catch((e) => { errors.push(`analytics: ${e.message}`); return []; })).map((a) => [String(a.campaign_id), a]));
    const rows = [];
    const contacts = [];
    const hot = [];
    for (const c of list) {
      const cid = String(c.id);
      const id = stableId(`instantly/${cid}`);
      const st = stats.get(cid) ?? {};
      const status = statusLabel(first(c.status, st.campaign_status));
      const sent = num(st.emails_sent_count) ?? 0;
      const row = {
        id, project_id: INSTANTLY_PROJECT, name: first(c.name, st.campaign_name, cid), status, raw: { ...c, campaign_id: cid },
        analytics: { emails_sent: sent, total_replies: num(first(st.reply_count_unique, st.reply_count)) ?? 0, hot_leads: 0,
          spend_usd: null, daily_budget_usd: null, leads_pool_used: num(st.contacted_count), collected_leads_total: num(st.leads_count) },
        live_status: { label: status, detail: null, sending_now: ACTIVE.test(String(status ?? '')), allowed_actions: allowedActions(first(c.status, st.campaign_status)) },
      };
      rows.push(row);
      if ((num(st.contacted_count) ?? sent) === 0) continue;
      try {
        const textOf = new Map();
        if ((row.analytics.total_replies ?? 0) > 0) {
          for (const m of await receivedEmails(client, { campaign_id: cid }).catch((e) => { errors.push(`emails ${cid}: ${e.message}`); return []; })) {
            const e = lower(first(m.lead, m.from_address_email));
            if (!e || m.is_auto_reply === 1) continue;
            if (!textOf.has(e)) textOf.set(e, { text: clip(first(m.content_preview, m.body?.text), 600), subject: first(m.subject), at: iso(m.timestamp_email) });
          }
        }
        for (const l of await leadPages(client, { campaign: cid, filter: 'FILTER_VAL_CONTACTED' })) {
          const email = lower(l.email);
          if (!email) continue;
          const interestN = num(l.lt_interest_status);
          const intent = interestName(l.lt_interest_status);
          const lastSent = iso(l.timestamp_last_contact);
          const replies = num(l.email_reply_count) ?? 0;
          const lastReply = replies > 0 || l.timestamp_last_reply ? iso(l.timestamp_last_reply) : null;
          const r = textOf.get(email);
          // Pret pergjigjen tone kur pergjigjja e lead-it eshte pas email-it tone te fundit dhe nuk eshte refuzim/OOO/cregjistrim.
          const needs = lastReply !== null && (lastSent === null || lastReply > lastSent) && !NO_REPLY_NEEDED.has(interestN) && num(l.status) !== -2 ? 1 : 0;
          // SUPOZIM: spec-u nuk ka numer te derguarish per lead; nje lead i kontaktuar = te pakten 1.
          contacts.push({ campaign: id, email, name: first(l.first_name), company: first(l.company_name), subject: r?.subject ?? null, intent,
            sent: lastSent ? 1 : 0, replies, sentAt: lastSent, replyAt: lastReply, needs });
          if (POSITIVE.has(interestN)) {
            const at = first(iso(l.timestamp_last_interest_change), lastReply, lastSent) ?? new Date().toISOString();
            // Email-i i vertete i pergjigjesit + teksti i pergjigjes: ne i shkruajme nga mailbox-i yne.
            hot.push({ person_id: email, campaign_id: id, became_hot_at: at, replied_at: lastReply ?? at, name: first(l.first_name), email, company_name: first(l.company_name),
              why_hot: r?.text ?? intent, note: null, raw: { ...l, reply_text: r?.text ?? null } });
            row.analytics.hot_leads += 1;
          }
        }
      } catch (e) {
        errors.push(`leads ${cid}: ${e.message}`);
      }
    }
    tx(db, () => {
      saveProject(db, account.id, INSTANTLY_PROJECT, 'instantly.ai', { id: INSTANTLY_PROJECT, domain: 'instantly.ai', note: 'Instantly nuk ka projekte; projekt sintetik per fushatat' });
      for (const r of rows) saveCampaign(db, account.id, r);
      const up = db.prepare(`INSERT INTO contacts (account_id,campaign_id,person_id,email,name,company_name,latest_subject,latest_intent,sent_count,reply_count,latest_sent_at,latest_reply_at,needs_reply,lead_status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET email=excluded.email, name=COALESCE(excluded.name,name), company_name=COALESCE(excluded.company_name,company_name),
        latest_subject=COALESCE(excluded.latest_subject,latest_subject), latest_intent=excluded.latest_intent, sent_count=excluded.sent_count, reply_count=excluded.reply_count,
        latest_sent_at=excluded.latest_sent_at, latest_reply_at=excluded.latest_reply_at, needs_reply=excluded.needs_reply, lead_status=excluded.lead_status`);
      for (const c of contacts) up.run(account.id, c.campaign, c.email, c.email, c.name, c.company, c.subject, c.intent, c.sent, c.replies, c.sentAt, c.replyAt, c.needs, c.intent);
    });
    mergeHotLeads(db, account.id, hot);
    Object.assign(summary, { campaigns: rows.length, contacts: contacts.length, hot: hot.length });
  } catch (error) {
    errors.push(error.message);
  }
  finishSync(db, account, errors);
  return { ...summary, errors };
}

/** start = POST /campaigns/{id}/activate, stop = POST /campaigns/{id}/pause (e gjithe fushata). Arkivimi: pa rruge te sigurt, refuzohet. */
export function campaignAction(client, raw, action) {
  const id = encodeURIComponent(raw.campaign_id);
  if (action === 'start') return client.post(`/campaigns/${id}/activate`);
  if (action === 'stop') return client.post(`/campaigns/${id}/pause`);
  throw Object.assign(new Error(`Instantly nuk mbeshtet "${action}" ketu (vetem start = activate dhe stop = pause)`), { status: 400 });
}

const msg = (m) => ({ id: m.id, thread_id: first(m.thread_id), direction: isReceived(m) ? 'inbound' : 'outbound', from: first(m.from_address_email, m.eaccount), to: first(m.to_address_email_list),
  subject: first(m.subject), text: first(m.body?.text, m.content_preview), at: first(m.timestamp_email, m.timestamp_created), eaccount: first(m.eaccount), auto_reply: m.is_auto_reply === 1 });

/** Biseda live: GET /emails?lead=<email>&campaign_id=... (unibox), nga me e vjetra. */
export async function getThread(client, raw, personId) {
  const email = String(personId).toLowerCase();
  const data = await client.get('/emails', { lead: email, campaign_id: raw.campaign_id, sort_order: 'asc', limit: 100 });
  const messages = listOf(data, 'items').map(msg);
  if (messages.length === 0) throw Object.assign(new Error(`Instantly: nuk ka email per ${email} ne kete fushate`), { status: 404 });
  return { person_id: email, thread_id: messages.find((m) => m.thread_id)?.thread_id ?? null, messages };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const html = (text) => esc(String(text).replace(/\r\n?/g, '\n')).replace(/\n/g, '<br/>');

/**
 * POST /emails/reply {eaccount, reply_to_uuid, subject, body:{text, html}}: Instantly e dergon nga mailbox-i i tyre (eaccount i pergjigjes),
 * NUK dergon nga mailbox-i yne. Pergjigjet normale behen nga mailbox-i yne; kjo eshte vetem per rastin kur dikush e kerkon qarte.
 */
export async function reply(client, raw, personId, bodyText) {
  const email = String(personId).toLowerCase();
  const data = await client.get('/emails', { lead: email, campaign_id: raw.campaign_id, sort_order: 'desc', limit: 50 });
  const last = listOf(data, 'items').find((m) => isReceived(m) && m.is_auto_reply !== 1);
  if (!last) throw Object.assign(new Error(`Instantly: ${email} nuk ka pergjigje ne kete fushate; pergjigjet behen nga mailbox-i yne`), { status: 404 });
  const subject = /^re:/i.test(String(last.subject ?? '').trim()) ? last.subject : `Re: ${last.subject ?? ''}`.trim();
  return client.post('/emails/reply', { eaccount: last.eaccount, reply_to_uuid: last.id, subject, body: { text: String(bodyText), html: html(bodyText) } });
}

// ---- Import (fushate e re nga lead-et tona) ----

const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 2000);
const KEY_OK = /^\w{1,64}$/;
const EMAIL_OK = /^[^\s@]+@[^\s@]+$/;

/**
 * Pranon `sequence` si [{subject?, body, delay_days}] (edhe delayDays): hapi 1 duhet subject pa "Re:", delay_days 0..60, deri 10 hapa.
 * delay_days = sa dite pas hapit paraardhes (si te ColdRig). Opsionale: timezone, send_window {start_hour,end_hour,days}, sending_accounts
 * (emailet e mailboxeve te Instantly qe dergojne), daily_limit. Variablat: {{firstName}}, {{company}} (-> {{companyName}}), {{last_name}}, {{job_title}}, {{company_domain}}, {{country}}
 * dhe cdo kolone tjeter e CSV-se si {{emri_i_kolones}} (custom_variables te Instantly).
 */
export function importOptions(args) {
  const seq = args.sequence;
  if (!Array.isArray(seq) || seq.length < 1 || seq.length > 10) throw Object.assign(new Error('Instantly: sequence kerkohet (1-10 hapa)'), { status: 400 });
  const sequence = seq.map((s, i) => {
    const subject = s.subject === undefined || s.subject === null || s.subject === '' ? undefined : String(s.subject);
    const body = String(s.body ?? '');
    const delayDays = Number(s.delay_days ?? s.delayDays ?? (i === 0 ? 0 : NaN));
    const bad = (m) => Object.assign(new Error(`Instantly: hapi ${i + 1}: ${m}`), { status: 400 });
    if (body === '' || body.length > 20000) throw bad('body kerkohet (1-20000 shkronja)');
    if (!Number.isInteger(delayDays) || delayDays < 0 || delayDays > 60) throw bad('delay_days kerkohet (numer i plote 0-60)');
    if (i === 0 && (subject === undefined || /^re:/i.test(subject.trim()))) throw bad('subject kerkohet dhe nuk fillon me "Re:"');
    if (subject !== undefined && (subject.length > 300 || /[\r\n\t]/.test(subject))) throw bad('subject: nje rresht, deri 300 shkronja');
    return { step: i + 1, ...(subject === undefined ? {} : { subject }), body, delayDays };
  });
  const w = args.send_window ?? args.sendWindow ?? {};
  const startHour = Number(w.start_hour ?? w.startHour ?? 8);
  const endHour = Number(w.end_hour ?? w.endHour ?? 16);
  const days = w.days ?? [1, 2, 3, 4, 5];
  if (!Number.isInteger(startHour) || !Number.isInteger(endHour) || startHour < 0 || endHour > 23 || endHour < startHour) throw Object.assign(new Error('Instantly: send_window: start_hour/end_hour 0-23, end >= start'), { status: 400 });
  if (!Array.isArray(days) || days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw Object.assign(new Error('Instantly: send_window.days: lista 0-6 (0 = e diel)'), { status: 400 });
  const accounts = args.sending_accounts ?? args.sendingAccounts;
  if (accounts !== undefined && (!Array.isArray(accounts) || accounts.some((a) => !EMAIL_OK.test(String(a))))) throw Object.assign(new Error('Instantly: sending_accounts = lista emailesh te mailboxeve te Instantly'), { status: 400 });
  const dailyLimit = args.daily_limit === undefined || args.daily_limit === null ? undefined : Number(args.daily_limit);
  if (dailyLimit !== undefined && (!Number.isInteger(dailyLimit) || dailyLimit < 1)) throw Object.assign(new Error('Instantly: daily_limit = numer i plote > 0'), { status: 400 });
  return {
    sequence, timezone: args.timezone ? String(args.timezone) : 'Europe/Belgrade', sendWindow: { startHour, endHour, days },
    sendingAccounts: accounts?.map((a) => String(a).trim().toLowerCase()), dailyLimit,
  };
}

/** Lead-i yne -> lead i Instantly: fushat nativ + custom_variables (spec-u: additionalProperties false, vlera tekst/numer/boolean). */
export function leadInput(l) {
  const vars = {};
  const put = (k, v) => { const s = oneLine(v); if (s !== '' && KEY_OK.test(k) && Object.keys(vars).length < 50) vars[k] = s; };
  for (const k of ['last_name', 'job_title', 'company_domain', 'linkedin_url', 'country']) put(k, l[k]);
  for (const [k, v] of Object.entries(l.extra ?? {})) put(k, v);
  const out = { email: l.email, first_name: oneLine(l.first_name).slice(0, 200), company_name: oneLine(l.company_name).slice(0, 200) };
  for (const [k, from] of [['last_name', 'last_name'], ['job_title', 'job_title']]) if (oneLine(l[from]) !== '') out[k] = oneLine(l[from]).slice(0, 200);
  if (oneLine(l.company_domain) !== '') out.website = oneLine(l.company_domain).slice(0, 200);
  return { ...out, custom_variables: vars };
}

/** Variablat tona -> te Instantly: {{company}} eshte {{companyName}} (firstName dhe custom_variables mbeten njesoj). */
const mapVars = (t) => String(t).replace(/\{\{\s*company\s*\}\}/g, '{{companyName}}');

/** Trupi i POST /campaigns: sekuenca jone, stop_on_reply ALWAYS true, pa nisur (krijohet draft; fillon vetem me campaign_action start). */
export function campaignBody(name, options) {
  const { sequence, timezone, sendWindow, sendingAccounts, dailyLimit } = options;
  const pad = (h) => `${String(h).padStart(2, '0')}:00`;
  // Instantly: `delay` i hapit = pritja para hapit TJETER; ne mbajme delay_days si pritje para hapit vete, ndaj zhvendoset nje pozicion.
  const steps = sequence.map((s, i) => ({
    type: 'email', delay: sequence[i + 1]?.delayDays ?? 0, delay_unit: 'days',
    variants: [{ subject: mapVars(s.subject ?? ''), body: html(mapVars(s.body)) }],
  }));
  const body = {
    name: String(name).slice(0, 200),
    campaign_schedule: { schedules: [{ name: 'Orari', timing: { from: pad(sendWindow.startHour), to: sendWindow.endHour >= 23 ? '23:59' : pad(sendWindow.endHour + 1) },
      days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), sendWindow.days.includes(d)])), timezone }] },
    sequences: [{ steps }],
    // stop_on_reply ALWAYS true: kush pergjigjet nuk merr me follow-up; biseden e marrim ne nga mailbox-i yne.
    stop_on_reply: true,
    insert_unsubscribe_header: true, open_tracking: false, link_tracking: false,
  };
  if (sendingAccounts && sendingAccounts.length > 0) body.email_list = sendingAccounts;
  if (dailyLimit !== undefined) body.daily_limit = dailyLimit;
  return body;
}

/** Bateri te deri ne 1000 lead (kufiri i POST /leads/add). */
export function batches(leads, size = MAX_BATCH) {
  const out = [];
  for (let i = 0; i < leads.length; i += size) out.push(leads.slice(i, i + size));
  return out;
}

/** idempotency_key i qendrueshem per bateri (i perhershem ne Instantly, ndaj nje celes i ri per cdo bateri). */
export const batchKey = (imp, n) => `lm-import-${imp.id}-${String(imp.created_at).replace(/\W/g, '')}-b${n}`.slice(0, 128);

export const campaignKey = (cid) => stableId(`instantly/${cid}`);

/* ---- Grepa e importit (shiko providers.js / imports.js): ofruesi e mban vete kodin e tij ---- */
const int = { type: 'integer' };
const str = { type: 'string' };

export const PROJECT = INSTANTLY_PROJECT;
export const API_BASE = INSTANTLY_BASE;
export const API_PATH = '/campaigns';
export const ACTION_DOC = 'start = activate, stop = pause, pa archive';
export const IMPORT_DOC = 'Instantly: sequence = [{subject (hapi 1), body, delay_days 0-60}] si ColdRig (pa offer), krijon fushate DRAFT me stop_on_reply gjithmone ne; opsionale sending_accounts (emailet e mailboxeve te Instantly te lidhura ne fushate; pa to, i lidhni ne UI te Instantly para start), timezone (parazgjedhja Europe/Belgrade, lista e Instantly), send_window, daily_limit. Variablat: {{firstName}}, {{company}} (-> {{companyName}}), {{last_name}}, {{job_title}}, {{company_domain}} dhe kolonat e CSV-se; pa preview_only.';
export const IMPORT_INPUT = {
  sequence: { type: 'array', description: 'Hapat e email-it', items: { type: 'object', properties: { subject: str, body: str, delay_days: int }, required: ['body'] } },
  timezone: { ...str, description: 'IANA' },
  send_window: { type: 'object', description: 'Ne timezone: {start_hour, end_hour, days}', properties: { start_hour: int, end_hour: int, days: { type: 'array', items: int } } },
  sending_accounts: { type: 'array', items: str, description: 'Emailet e mailboxeve te Instantly qe dergojne' },
  daily_limit: { ...int, description: 'Kufiri ditor i fushates' },
};

/**
 * Instantly: POST /campaigns krijon nje fushate DRAFT (nuk nis vete), pastaj POST /leads/add ne bateri 1000 me idempotency_key te qendrueshem
 * per bateri (nje retry nuk i fut lead-et dy here). stop_on_reply eshte gjithmone ne trupin e krijimit (campaignBody). task_id mban campaignId te Instantly.
 * Nese krijimi ktheu status aktiv (nuk pritet), e pauzojme menjehere. Nje 4xx pasi fushata ekziston e kalon importin ne `failed` dhe i mban
 * email-et te rezervuara (lead-e mund te jene futur pjeserisht); gjithcka e pasigurt provohet perseri.
 */
// skip_if_in_workspace: nje kontakt qe Instantly e ka tashme (cregjistruar, bounce, ose ne blocklist) nuk rifutet kurre ne nje fushate.
export async function runImport(db, imp, client, h) {
  let cid = imp.task_id;
  try {
    if (!cid) {
      const out = await h.withRetry(() => client.post('/campaigns', campaignBody(imp.name, JSON.parse(imp.options ?? '{}'))));
      cid = out?.id ? String(out.id) : null;
      if (!cid) { h.release(db, imp.id); return h.setImport(db, imp.id, { status: 'empty', result: out ?? null, error: null }); }
      h.setImport(db, imp.id, { status: 'created_not_stopped', task_id: cid, campaign_id: campaignKey(cid), result: { campaign_id: cid, status: out.status ?? null }, error: null });
      if (out.status === 1) await h.withRetry(() => client.post(`/campaigns/${encodeURIComponent(cid)}/pause`));
    }
    const total = { leads_uploaded: 0, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, skipped_count: 0, batches: 0 };
    for (const [n, part] of batches(JSON.parse(imp.leads), MAX_BATCH).entries()) {
      const r = await h.withRetry(() => client.post('/leads/add', { campaign_id: cid, leads: part.map(leadInput), skip_if_in_workspace: true, idempotency_key: batchKey(imp, n + 1) }));
      for (const k of Object.keys(total)) total[k] += Number(r?.[k] ?? 0);
      total.batches += 1;
    }
    return h.setImport(db, imp.id, { status: 'stopped', result: { campaign_id: cid, ...total }, error: null });
  } catch (error) {
    if (cid && !h.isTransient(error)) return h.setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    if (!cid && !h.isTransient(error)) {
      h.release(db, imp.id);
      return h.setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    }
    return h.setImport(db, imp.id, { status: cid ? 'created_not_stopped' : 'queued', error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}
