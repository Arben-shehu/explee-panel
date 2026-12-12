/**
 * Woodpecker (https://woodpecker.co, API https://api.woodpecker.co/rest, docs https://developers.woodpecker.co).
 * Nje "account" = nje API key (header `x-api-key`, jo Bearer). API-ja eshte shtese me pagese (falas ne trial 14-ditor).
 * Woodpecker dergon nga mailbox-et qe lidhen aty; ne e perdorim vetem per te hapur bisedën me lead-et tona.
 * Kur lead-i pergjigjet, biseden e marrim ne nga mailbox-i yne: reply() refuzohet me qellim.
 *   fushate -> /v1/campaign_list (id i panelit = stableId(campaignId), origjinali te raw.campaign_id)
 *   prospektet e fushates (/v1/prospects) -> contacts (person_id = email), inbox (/v2/inbox/messages) -> teksti i pergjigjes
 *   interest_level INTERESTED (vendoset nga njeriu ose nga AI-ja e Woodpecker) -> hot_leads.
 * Woodpecker nuk ka projekte: nje projekt sintetik per llogari mban fushatat.
 * Import: POST /v2/campaigns/create-draft (status DRAFT, nuk nis vete) + POST /v1/add_prospects_campaign; nisja = campaign_action start (run).
 * Stop-on-reply: Woodpecker e ndalon sekuencen per nje prospekt sapo ai pergjigjet (statusi REPLIED); nuk ka cilesim per ta fikur, prandaj eshte gjithmone aktiv.
 * SUPOZIM = shape qe docs nuk e tregon qarte.
 */
import { tx } from './db.js';
import { checkPath } from './explee.js';
import { mergeHotLeads } from './sync.js';
import { ACTIVE, VendorError, clip, finishSync, first, listOf, lower, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const WOODPECKER_BASE = 'https://api.woodpecker.co/rest';
export const WOODPECKER_PROJECT = stableId('woodpecker/account');
const MAX_PAGES = 20;
const PER_PROSPECTS = 1000; // maksimumi i /v1/prospects
const PER_INBOX = 50; // maksimumi i /v2/inbox/messages

/** Klient i hollë: key-i dergohet vetem te WOODPECKER_BASE, ne header `x-api-key`. 204 (pa trup) kthen null. */
export function createClient(apiKey, { fetchImpl = fetch, timeoutMs = 90_000 } = {}) {
  async function request(method, p, { query, body, headers } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const url = `${WOODPECKER_BASE}${checkPath(p)}${qs.size > 0 ? `?${qs}` : ''}`;
    const res = await fetchImpl(url, {
      method,
      headers: { 'x-api-key': apiKey, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = text;
    try { data = text === '' ? null : JSON.parse(text); } catch { /* mbaj tekstin */ }
    if (!res.ok) throw new VendorError('Woodpecker', res.status, data);
    return data;
  }
  return {
    request,
    get: (p, query) => request('GET', p, { query }),
    post: (p, body, headers) => request('POST', p, { body: body ?? {}, headers }),
  };
}

/** GET /v2/users (dokumentuar): {content:[{name,email,role}]}. Emri i organizates nuk jepet, ndaj marrim administratorin e pare. Plani nuk jepet nga API. */
export async function verify(client) {
  const u = await client.get('/v2/users');
  const users = listOf(u, 'content');
  const admin = users.find((x) => x.role === 'admin') ?? users[0];
  return { org_name: first(admin?.email, admin?.name) ?? 'Woodpecker', plan: 'API' };
}

const stripHtml = (h) => (typeof h === 'string' ? h.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div)>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&') : null);

function allowedActions(status) {
  const s = String(status ?? '').toUpperCase();
  if (s === 'RUNNING') return ['stop'];
  if (['PAUSED', 'STOPPED', 'DRAFT', 'EDITED'].includes(s)) return ['start'];
  return [];
}

/** Mesazhet e inbox-it per fushatat (me te renë se pari); cursor pagination sipas docs. */
async function inboxMessages(client, campaignIds) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await client.get('/v2/inbox/messages', { campaign_ids: campaignIds.join(','), per_page: PER_INBOX, next_page_cursor: cursor });
    out.push(...listOf(data, 'content'));
    cursor = first(data?.pagination?.next_page_cursor);
    if (cursor === null) break;
  }
  return out;
}

/** Pergjigje automatike, bounce, cregjistrim: jo pergjigje njerezore. */
function isHuman(m) {
  if (m.bounced) return false;
  const c = listOf(m.campaigns)[0];
  const st = String(c?.prospect?.status ?? '');
  if (['AUTOREPLIED', 'BOUNCED', 'OPT_OUT', 'BLACKLIST', 'INVALID'].includes(st)) return false;
  return !listOf(c?.prospect?.status_reasons).some((r) => r?.reason === 'AUTOREPLIED');
}

async function prospectsOf(client, cid) {
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const rows = listOf(await client.get('/v1/prospects', { campaigns_id: cid, per_page: PER_PROSPECTS, page }));
    out.push(...rows);
    if (rows.length < PER_PROSPECTS) break;
  }
  return out;
}

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 1, campaigns: 0, contacts: 0, hot: 0 };
  try {
    // 204 = asnje fushate (trup bosh -> null)
    const list = listOf(await client.get('/v1/campaign_list'));
    const rows = [];
    const contacts = [];
    const hot = [];
    const active = [];
    for (const c of list) {
      const cid = String(c.id);
      const id = stableId(`woodpecker/${cid}`);
      // /v1/campaign_list?id=X kthen nje varg me nje objekt me `stats` (docs); SUPOZIM: 204 = pa statistika.
      const detail = await client.get('/v1/campaign_list', { id: cid }).then((d) => listOf(d)[0] ?? null).catch((e) => { errors.push(`stats ${cid}: ${e.message}`); return null; });
      const s = detail?.stats ?? {};
      rows.push({
        id, project_id: WOODPECKER_PROJECT, name: first(c.name, cid), status: c.status, raw: { ...c, campaign_id: cid },
        analytics: { emails_sent: num(s.sent) ?? 0, total_replies: num(s.replied) ?? 0, hot_leads: num(s.interested) ?? 0, spend_usd: null, daily_budget_usd: null,
          leads_pool_used: num(s.delivery), collected_leads_total: num(s.prospects) },
        live_status: { label: c.status, detail: first(c.error), sending_now: ACTIVE.test(String(c.status ?? '')), allowed_actions: allowedActions(c.status) },
      });
      if ((num(s.sent) ?? 0) > 0 || (num(s.replied) ?? 0) > 0) active.push({ cid, id });
    }
    // Teksti i pergjigjes + subject: nga inbox-i, sipas email-it te prospektit (me e reja fiton)
    const byEmail = new Map();
    if (active.length > 0) {
      const msgs = await inboxMessages(client, active.map((w) => w.cid)).catch((e) => { errors.push(`inbox: ${e.message}`); return []; });
      for (const m of msgs) {
        const email = lower(m.from_email);
        if (email && !byEmail.has(email) && isHuman(m)) byEmail.set(email, m);
      }
    }
    for (const { cid, id } of active) {
      try {
        for (const p of await prospectsOf(client, cid)) {
          const email = lower(p.email);
          if (!email) continue;
          const lastReply = first(p['last replied'], p.last_replied);
          const level = first(p.interest_level?.level, p.interested);
          const interest = level && level !== 'NOT_MARKED' ? level : null;
          // pret pergjigjen tone: kane pergjigjur dhe nuk kane thene "jo, faleminderit"
          const needs = p.status === 'REPLIED' && level !== 'NOT_INTERESTED' ? 1 : 0;
          const msg = byEmail.get(email);
          contacts.push({ campaign: id, email, name: first(p.first_name), company: first(p.company), subject: first(msg?.subject), intent: interest, sent: num(p.sent_mails) ?? 0,
            replies: p.status === 'REPLIED' || lastReply !== null ? 1 : 0, sentAt: first(p.last_contacted), replyAt: first(lastReply), needs });
          // Hot = INTERESTED (vendoset nga njeriu ose AI-ja e Woodpecker). API ka sentiment, ndaj nuk marrim cdo pergjigje njerezore.
          if (level === 'INTERESTED') {
            const at = first(msg?.stamp, lastReply, p.last_contacted, p.updated) ?? new Date().toISOString();
            const text = clip(stripHtml(msg?.body?.html), 600);
            hot.push({ person_id: email, campaign_id: id, became_hot_at: at, replied_at: first(msg?.stamp, lastReply) ?? at, name: first(p.first_name), email, job_title: first(p.title),
              company_name: first(p.company), phone: first(p.phone), why_hot: text ?? 'INTERESTED', raw: { ...p, reply_text: text, inbox_id: msg?.id ?? null } });
          }
        }
      } catch (e) {
        errors.push(`prospects ${cid}: ${e.message}`);
      }
    }
    tx(db, () => {
      saveProject(db, account.id, WOODPECKER_PROJECT, 'woodpecker.co', { id: WOODPECKER_PROJECT, domain: 'woodpecker.co', note: 'Woodpecker nuk ka projekte; projekt sintetik per fushatat' });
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

/** start = run (nis ose vazhdon), stop = pause. Arkivimi nuk ekziston ne kete panel. */
export function campaignAction(client, raw, action) {
  const id = encodeURIComponent(raw.campaign_id);
  if (action === 'start') return client.post(`/v2/campaigns/${id}/run`);
  if (action === 'stop') return client.post(`/v2/campaigns/${id}/pause`);
  throw Object.assign(new Error(`Woodpecker nuk mbeshtet "${action}" (vetem start = run dhe stop = pause)`), { status: 400 });
}

/** Biseda: vetem pergjigjet e prospektit nga inbox-i i Woodpecker (email-et qe dergoi Woodpecker nuk jepen nga API). */
export async function getThread(client, raw, personId) {
  const email = String(personId).toLowerCase();
  const all = await inboxMessages(client, [raw.campaign_id]);
  const messages = all.filter((m) => lower(m.from_email) === email).reverse()
    .map((m) => ({ id: m.id, direction: 'inbound', at: m.stamp, subject: m.subject, text: stripHtml(m.body?.html), interest_level: m.campaigns?.[0]?.prospect?.interest_level?.level ?? null }));
  if (messages.length === 0) throw Object.assign(new Error(`Woodpecker: nuk ka pergjigje ne inbox per ${email} ne kete fushate`), { status: 404 });
  return { person_id: email, messages };
}

/** Pergjigjet behen nga mailbox-i yne, jo nga mailbox-et e Woodpecker (edhe pse API ka POST /v2/inbox/messages/{id}/reply). */
export function reply() {
  throw Object.assign(new Error('Woodpecker: pergjigjet behen nga mailbox-i yne, jo nga Woodpecker (shkruaji lead-it direkt me email-in e tij)'), { status: 400 });
}

// ---- Import (fushate e re nga lead-et tona, e krijuar si DRAFT) ----

const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 2000);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Variablat standarde te Woodpecker; kolonat e tjera te CSV-se bien SNIPPET1..SNIPPET15 (SUPOZIM sintakse {{SNIPPETn}}). */
const STANDARD = {
  firstName: 'FIRST_NAME', first_name: 'FIRST_NAME', last_name: 'LAST_NAME', company: 'COMPANY', company_name: 'COMPANY', job_title: 'TITLE', company_domain: 'WEBSITE',
  website: 'WEBSITE', linkedin_url: 'LINKEDIN_URL', country: 'COUNTRY', city: 'CITY', industry: 'INDUSTRY', phone: 'PHONE', state: 'STATE', address: 'ADDRESS',
};
const NATIVE_EXTRA = ['city', 'industry', 'phone', 'state', 'address'];
const snippetColumns = (leads) => [...new Set(leads.flatMap((l) => Object.keys(l.extra ?? {})))].filter((k) => !NATIVE_EXTRA.includes(k) && !Object.hasOwn(STANDARD, k)).sort();

/** {{emri}} -> sintaksa e Woodpecker. Emrat me shkronja te medha ({{UNSUBSCRIBE}}, {{SPINTAX | ...}}) kalojne si jane. */
function mapVars(text, snippets, where) {
  return text.replace(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, (all, name) => {
    if (Object.hasOwn(STANDARD, name)) return `{{${STANDARD[name]}}}`;
    if (Object.hasOwn(snippets, name)) return `{{${snippets[name]}}}`;
    if (/^[A-Z][A-Z0-9_]*$/.test(name)) return all;
    throw Object.assign(new Error(`Woodpecker: ${where}: variabla {{${name}}} nuk eshte kolone e CSV-se`), { status: 400 });
  });
}

/** Tekst i thjeshte -> HTML (paragrafe me <br>) + lidhja e cregjistrimit ({{UNSUBSCRIBE}} sipas docs). */
const toHtml = (text, unsub) => `${text.split(/\n{2,}/).map((p) => `<div>${esc(p).replace(/\n/g, '<br />')}</div>`).join('<div><br /></div>')}<div><br /></div><div><a href="{{UNSUBSCRIBE}}">${esc(unsub)}</a></div>`;

const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
const hh = (h) => `${String(h).padStart(2, '0')}:00`;

/**
 * Pranon `sequence` si [{subject?, body, delay_days}], deri 10 hapa (si ColdRig). Hapi 1 kerkon subject pa "Re:"; hapat e tjere pa subject dergohen ne te njejten fije.
 * delay_days i hapave 2+ duhet te jete 1..60 (Woodpecker: minimumi 1 dite). `offer` nuk perdoret (Woodpecker nuk shkruan tekst).
 */
export function importOptions(args, leads = []) {
  const seq = args.sequence;
  if (!Array.isArray(seq) || seq.length < 1 || seq.length > 10) throw Object.assign(new Error('Woodpecker: sequence kerkohet (1-10 hapa)'), { status: 400 });
  const cols = snippetColumns(leads);
  if (cols.length > 15) throw Object.assign(new Error(`Woodpecker: CSV ka ${cols.length} kolona shtese, maksimumi 15 (SNIPPET1-15)`), { status: 400 });
  const snippets = Object.fromEntries(cols.map((c, i) => [c, `SNIPPET${i + 1}`]));
  const unsub = String(args.unsubscribe_text ?? 'Unsubscribe').slice(0, 200);
  const sequence = seq.map((s, i) => {
    const bad = (m) => Object.assign(new Error(`Woodpecker: hapi ${i + 1}: ${m}`), { status: 400 });
    const subject = s.subject === undefined || s.subject === null || s.subject === '' ? null : String(s.subject);
    const body = String(s.body ?? '');
    const delayDays = i === 0 ? 0 : Number(s.delay_days ?? s.delayDays);
    if (body === '' || body.length > 20000) throw bad('body kerkohet (1-20000 shkronja)');
    if (i > 0 && (!Number.isInteger(delayDays) || delayDays < 1 || delayDays > 60)) throw bad('delay_days kerkohet (numer i plote 1-60)');
    if (i === 0 && (subject === null || /^re:/i.test(subject.trim()))) throw bad('subject kerkohet dhe nuk fillon me "Re:"');
    if (subject !== null && (subject.length > 300 || /[\r\n\t]/.test(subject))) throw bad('subject: nje rresht, deri 300 shkronja');
    return { subject: subject === null ? null : mapVars(subject, snippets, `hapi ${i + 1} subject`), html: toHtml(mapVars(body, snippets, `hapi ${i + 1} body`), unsub), delayDays };
  });
  const w = args.send_window ?? args.sendWindow ?? {};
  const start = Number(w.start_hour ?? w.startHour ?? 8);
  const end = Number(w.end_hour ?? w.endHour ?? 16);
  const days = w.days ?? [1, 2, 3, 4, 5];
  if (![start, end].every((h) => Number.isInteger(h) && h >= 0 && h <= 23) || end < start) throw Object.assign(new Error('Woodpecker: send_window: start_hour/end_hour 0-23, end >= start'), { status: 400 });
  if (!Array.isArray(days) || days.length === 0 || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw Object.assign(new Error('Woodpecker: send_window.days: nje varg 0-6 (0 = e diel)'), { status: 400 });
  const deliveryTime = Object.fromEntries([...new Set(days)].map((d) => [DAYS[d], [{ from: hh(start), to: end === 23 ? '24:00' : hh(end + 1) }]]));
  const dailyEnroll = args.daily_enroll === undefined ? 50 : Number(args.daily_enroll);
  if (!Number.isInteger(dailyEnroll) || dailyEnroll < 1 || dailyEnroll > 500) throw Object.assign(new Error('Woodpecker: daily_enroll 1-500'), { status: 400 });
  const mailboxIds = Array.isArray(args.mailbox_ids) ? args.mailbox_ids.map(Number).filter((n) => Number.isInteger(n)) : null;
  return { sequence, snippets, timezone: args.timezone ? String(args.timezone) : 'Europe/Rome', deliveryTime, dailyEnroll, mailboxIds };
}

/** Emri ne Woodpecker mban id e importit: pas nje timeout-i e gjejme fushaten e krijuar ne vend qe te krijojme dublikate (API nuk ka Idempotency-Key). */
export const campaignName = (imp) => `${String(imp.name).slice(0, 80)} [import ${imp.id}]`;

/** Trupi i POST /v2/campaigns/create-draft: START -> EMAIL -> EMAIL..., me GDPR + List-Unsubscribe. Statusi DRAFT: nuk nis vete. */
export function draftBody(name, options, mailboxIds) {
  let step = null;
  for (let i = options.sequence.length - 1; i >= 0; i -= 1) {
    const s = options.sequence[i];
    step = { type: 'EMAIL', ...(i === 0 ? {} : { followup_after: { range: 'DAY', value: s.delayDays } }), delivery_time: options.deliveryTime,
      body: { versions: [{ subject: s.subject, message: s.html, signature: 'SENDER', track_opens: false }] }, followup: step };
  }
  return { name, email_account_ids: mailboxIds, settings: { timezone: options.timezone, daily_enroll: options.dailyEnroll, gdpr_unsubscribe: true, list_unsubscribe: true }, steps: { type: 'START', followup: step } };
}

/** Lead-i yne -> prospekt i Woodpecker: fushat standarde + snippet1..15 per kolonat e tjera. `force` nuk vihet kurre (nuk kontaktohet kush ka pergjigjur ose eshte cregjistruar). */
export function prospectOf(l, snippets) {
  const p = { email: l.email };
  const set = (k, v) => { const s = oneLine(v); if (s !== '') p[k] = s; };
  set('first_name', l.first_name); set('last_name', l.last_name); set('company', l.company_name); set('title', l.job_title);
  set('website', l.company_domain); set('linkedin_url', l.linkedin_url); set('country', l.country);
  for (const [k, v] of Object.entries(l.extra ?? {})) {
    if (Object.hasOwn(snippets, k)) set(snippets[k].toLowerCase(), v);
    else if (NATIVE_EXTRA.includes(k)) set(k, v);
  }
  return p;
}

export const addProspectsBody = (cid, name, leads, snippets) => ({ campaign: { campaign_id: Number(cid) }, file_name: `lead-marketing ${name}`.slice(0, 120), prospects: leads.map((l) => prospectOf(l, snippets)) });

/** SMTP mailbox-et e perdorshme (pa gabim, pa nevoje rilidhjeje). */
export const usableMailboxes = (list) => listOf(list).filter((m) => m.type === 'SMTP' && !m.details?.error && !m.details?.reconnect_required).map((m) => m.id);

export const campaignKey = (cid) => stableId(`woodpecker/${cid}`);

/* ---- Grepa e importit (shiko providers.js / imports.js): ofruesi e mban vete kodin e tij ---- */
const int = { type: 'integer' };
const str = { type: 'string' };

export const PROJECT = WOODPECKER_PROJECT;
export const API_BASE = WOODPECKER_BASE;
export const API_PATH = '/v1/campaign_list';
export const ACTION_DOC = 'start = run, stop = pause, pa archive';
export const IMPORT_DOC = 'Woodpecker: sequence si ColdRig (offer nuk duhet; delay_days 1-60 per hapat 2+), krijon fushate DRAFT me prospektet tona; stop-on-reply eshte gjithmone aktiv ne Woodpecker; nuk ka preview. Variablat: {{firstName}}, {{company}}, {{job_title}}, {{city}}... mapohen ne {{FIRST_NAME}}, {{COMPANY}}, {{TITLE}}...; kolonat e tjera te CSV-se ne {{SNIPPET1..15}}. Mailbox-et e perdorshme te llogarise lidhen vete (ose mailbox_ids). Shton lidhjen {{UNSUBSCRIBE}} (unsubscribe_text).';
export const IMPORT_INPUT = {
  sequence: { type: 'array', description: 'Hapat e email-it', items: { type: 'object', properties: { subject: str, body: str, delay_days: int }, required: ['body'] } },
  timezone: { ...str, description: 'IANA' },
  send_window: { type: 'object', description: 'Ne timezone: {start_hour, end_hour, days}', properties: { start_hour: int, end_hour: int, days: { type: 'array', items: int } } },
  unsubscribe_text: { ...str, description: 'Teksti i lidhjes se cregjistrimit' },
  daily_enroll: { ...int, description: 'Vetem Woodpecker: prospekte te rinj ne dite per mailbox (1-500, parazgjedhja 50)' },
  mailbox_ids: { type: 'array', items: int, description: 'Vetem Woodpecker: SMTP mailbox ids (parazgjedhja: te gjitha te perdorshmet)' },
};

const listFound = (data, name) => (Array.isArray(data) ? data : []).find((c) => c.name === name) ?? null;

/**
 * Woodpecker: krijon fushaten si DRAFT (nuk nis vete, nuk duhet pauze), pastaj shton prospektet. Nisja = campaign_action start (run).
 * API nuk ka Idempotency-Key: emri i fushates mban id e importit dhe para cdo krijimi te ri kerkojme nje fushate me te njejtin emer.
 * task_id mban campaignId te Woodpecker. 4xx para krijimit i liron email-et; pas krijimit email-et mbeten te rezervuara (mund te jene shtuar pjeserisht).
 * Stop-on-reply eshte gjithmone aktiv ne Woodpecker; `force` nuk dergohet kurre (prospectOf).
 */
export async function runImport(db, imp, client, h) {
  let cid = imp.task_id;
  const opts = JSON.parse(imp.options ?? '{}');
  const retry = async (fn) => { for (let i = 1; ; i += 1) { try { return await fn(); } catch (e) { if (!h.isTransient(e) || i >= 5) throw e; await h.sleep(Math.min(h.timing.pollMs * 2 ** i, 60_000)); } } };
  try {
    if (!cid) {
      const name = campaignName(imp);
      const existing = listFound(await retry(() => client.get('/v1/campaign_list')), name);
      if (existing) cid = String(existing.id);
      else {
        const mailboxIds = opts.mailboxIds ?? usableMailboxes(await retry(() => client.get('/v2/mailboxes')));
        const out = await retry(() => client.post('/v2/campaigns/create-draft', draftBody(name, opts, mailboxIds)));
        cid = out?.id ? String(out.id) : null;
        if (!cid) { h.release(db, imp.id); return h.setImport(db, imp.id, { status: 'empty', result: out ?? null, error: null }); }
        h.setImport(db, imp.id, { result: { mailboxes: mailboxIds.length } });
      }
      h.setImport(db, imp.id, { status: 'created_not_stopped', task_id: cid, campaign_id: campaignKey(cid), error: null });
    }
    // Prospektet e shtuara dy here (rifillim) kthehen si DUPLICATE, jo si gabim.
    const out = await retry(() => client.post('/v1/add_prospects_campaign', addProspectsBody(cid, imp.name, JSON.parse(imp.leads), opts.snippets ?? {})));
    const rows = out?.prospects ?? [];
    const refused = rows.filter((r) => r.status === 'ERROR').length;
    const prev = JSON.parse(db.prepare('SELECT result FROM imports WHERE id=?').get(imp.id).result ?? '{}');
    return h.setImport(db, imp.id, { status: 'stopped', result: { ...prev, added: rows.length - refused, refused, errors: rows.filter((r) => r.status === 'ERROR').slice(0, 20) }, error: null });
  } catch (error) {
    if (!cid && !h.isTransient(error)) {
      h.release(db, imp.id);
      return h.setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    }
    if (cid && !h.isTransient(error)) return h.setImport(db, imp.id, { status: 'failed', error: `Fushata ${cid} u krijua por prospektet nuk u shtuan: ${error.message}`.slice(0, 2000) });
    return h.setImport(db, imp.id, { status: cid ? 'created_not_stopped' : 'queued', error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}
