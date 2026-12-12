/**
 * Smartlead (https://api.smartlead.ai, OpenAPI i publikuar ne /openapi/core.json). Nje "account" = nje API key Smartlead.
 * Smartlead dergon nga mailboxet qe menaxhon vete (SmartSenders); ne e perdorim vetem per te HAPUR bisedën: email-in e pare
 * dhe follow-up-et, te lead-et tona. Sapo lead-i pergjigjet, biseden e marrim nga mailbox-i yne.
 *   fushate -> campaigns (id i panelit = stableId(`smartlead/${id}`), origjinali te raw.campaign_id),
 *   /campaigns/{id}/statistics + /leads -> contacts (person_id = email), kategori pozitive -> hot_leads.
 * Auth: docs lejojne `Authorization: Bearer`, `X-API-Key` ose `?api_key=`; perdorim Bearer (celesi nuk futet kurre ne URL,
 * ndaj nuk rrjedh as ne gabime). Gabimet pastrohen prape nga celesi per siguri.
 * Smartlead nuk ka projekte: nje projekt sintetik per llogari mban fushatat.
 */
import { tx } from './db.js';
import { mergeHotLeads } from './sync.js';
import { clip, finishSync, first, later, listOf, lower, makeBearerClient, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const SMARTLEAD_BASE = 'https://server.smartlead.ai/api/v1';

/** Klient Bearer me nje shtrese qe heq celesin nga cdo mesazh gabimi (VendorError mban trupin e pergjigjes). */
export function createClient(key, opts) {
  const inner = makeBearerClient('Smartlead', SMARTLEAD_BASE, key, opts);
  const clean = (e) => {
    if (key && typeof e?.message === 'string') e.message = e.message.split(key).join('***');
    throw e;
  };
  const request = (method, p, o) => inner.request(method, p, o).catch(clean);
  return { request, get: (p, query) => request('GET', p, { query }), post: (p, body, headers) => request('POST', p, { body: body ?? {}, headers }) };
}

export const SMARTLEAD_PROJECT = stableId('smartlead/account');
const MAX_PAGES = 100;
const enc = encodeURIComponent;
/** Lista globale e bllokimit, cregjistrimet, bounce-t e komunitetit dhe lead-et e fushatave te tjera respektohen gjithmone (kurre mos i anashkalo). */
const RESPECT_SUPPRESSION = { ignore_global_block_list: false, ignore_unsubscribe_list: false, ignore_community_bounce_list: false, ignore_duplicate_leads_in_other_campaign: false };
const ADD_CHUNK = 400; // docs: deri 1000 per kerkese; mbajme 400 per te qene ne anen e sigurt

/** GET /users/get-by-api-key -> {data:{name,email,plan_details:{plan_type}}} (SUPOZIM: lexohet edhe pa mbeshtjellesin `data`). */
export async function verify(client) {
  const r = await client.get('/users/get-by-api-key');
  const a = r?.data ?? r;
  const p = a?.plan_details;
  return { org_name: first(a?.name, a?.email) ?? 'Smartlead', plan: first(typeof p === 'string' ? p : p?.plan_type, a?.plan) };
}

const iso = (v) => { const t = Date.parse(v ?? ''); return Number.isNaN(t) ? null : new Date(t).toISOString(); };

const status = (c) => String(c.status ?? '').toUpperCase();
function allowedActions(s) {
  if (s === 'ACTIVE') return ['stop'];
  if (['PAUSED', 'DRAFTED', 'STOPPED'].includes(s)) return ['start'];
  return [];
}

/** Faqezim me offset: `fetch(offset)` kthen listen; ndalet kur faqja eshte me e shkurter se `size`. */
async function paged(fetch, size) {
  const out = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const rows = await fetch(page * size);
    out.push(...rows);
    if (rows.length < size) break;
  }
  return out;
}

const positiveIds = (cats) => new Set(listOf(cats, 'data').filter((c) => c.sentiment_type === 'positive' || /^(interested|meeting|booked|positive)/i.test(c.name ?? '')).map((c) => Number(c.id)));

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 1, campaigns: 0, contacts: 0, hot: 0 };
  try {
    const list = listOf(await client.get('/campaigns'), 'campaigns', 'data');
    const cats = await client.get('/leads/fetch-categories').catch((e) => { errors.push(`categories: ${e.message}`); return []; });
    const positive = positiveIds(cats);
    const rows = [];
    const contacts = [];
    const hot = [];
    for (const c of list) {
      const cid = String(c.id);
      const id = stableId(`smartlead/${cid}`);
      const an = await client.get(`/campaigns/${enc(cid)}/analytics`).catch((e) => { errors.push(`analytics ${cid}: ${e.message}`); return null; });
      const st = status(c);
      const stats = an?.campaign_lead_stats ?? {};
      rows.push({
        id, project_id: SMARTLEAD_PROJECT, name: first(c.name, cid), status: c.status ?? null, raw: { ...c, campaign_id: cid },
        analytics: { emails_sent: num(an?.sent_count) ?? 0, total_replies: num(an?.reply_count) ?? 0, hot_leads: num(stats.interested) ?? 0,
          spend_usd: null, daily_budget_usd: null, leads_pool_used: num(an?.unique_sent_count), collected_leads_total: num(an?.total_count) },
        live_status: { label: c.status ?? null, detail: null, sending_now: st === 'ACTIVE', allowed_actions: allowedActions(st) },
      });
      if ((num(an?.sent_count) ?? 0) === 0) continue;
      try {
        // Emailet e derguara: nje rresht per email, me reply_time kur lead-i ka pergjigjur (SUPOZIM: reply_time vendoset te rreshti i dergimit).
        const stat = await paged((offset) => client.get(`/campaigns/${enc(cid)}/statistics`, { offset, limit: 1000 }).then((r) => listOf(r, 'data')), 1000);
        const lead = await paged((offset) => client.get(`/campaigns/${enc(cid)}/leads`, { offset, limit: 100 }).then((r) => listOf(r, 'data')), 100);
        const by = new Map();
        for (const s of stat) {
          const email = lower(s.lead_email);
          if (!email) continue;
          const a = by.get(email) ?? { sent: 0, replies: 0, lastSent: null, lastReply: null, subject: null, unsub: false };
          if (s.sent_time) { a.sent += 1; a.lastSent = later(a.lastSent, iso(s.sent_time)); }
          if (s.reply_time && !s.ignore_reply) { a.replies += 1; a.lastReply = later(a.lastReply, iso(s.reply_time)); }
          a.subject = first(a.subject, s.email_subject);
          a.unsub = a.unsub || s.is_unsubscribed === true;
          by.set(email, a);
        }
        for (const m of lead) {
          const l = m.lead ?? {};
          const email = lower(l.email);
          if (!email) continue;
          const a = by.get(email) ?? { sent: 0, replies: 0, lastSent: null, lastReply: null, subject: null, unsub: false };
          const catId = num(m.lead_category_id);
          const isHot = catId !== null && positive.has(catId);
          const name = [l.first_name, l.last_name].filter(Boolean).join(' ') || null;
          const needs = a.replies > 0 && (a.lastSent === null || a.lastReply > a.lastSent) && !a.unsub && !l.is_unsubscribed ? 1 : 0;
          const intent = catId === null ? null : (isHot ? 'interested' : `category:${catId}`);
          contacts.push({ campaign: id, email, name, company: first(l.company_name), subject: a.subject, intent, sent: a.sent, replies: a.replies, sentAt: a.lastSent, replyAt: a.lastReply, needs });
          if (isHot) {
            const at = first(a.lastReply, a.lastSent, iso(m.created_at)) ?? new Date().toISOString();
            // Email-i i vertete + teksti i pergjigjes: ne i shkruajme nga mailbox-i yne, jo nga Smartlead.
            const text = await replyText(client, cid, l.id).catch(() => null);
            hot.push({ person_id: email, campaign_id: id, became_hot_at: at, replied_at: a.lastReply ?? at, name: first(l.first_name), email, company_name: first(l.company_name),
              why_hot: text ?? 'interested', note: null, raw: { lead_id: l.id, lead_category_id: catId, reply_text: text } });
          }
        }
      } catch (e) {
        errors.push(`leads ${cid}: ${e.message}`);
      }
    }
    tx(db, () => {
      saveProject(db, account.id, SMARTLEAD_PROJECT, 'smartlead.ai', { id: SMARTLEAD_PROJECT, domain: 'smartlead.ai', note: 'Smartlead nuk ka projekte; projekt sintetik per fushatat' });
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

const plain = (h) => clip(String(h ?? '').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' '), 600);

/** Mesazhet e nje lead-i: GET /campaigns/{id}/leads/{lead_id}/message-history -> {history:[{type SENT|REPLY, stats_id, message_id, time, email_body, subject, from, to}]}. */
async function history(client, cid, leadId) {
  const r = await client.get(`/campaigns/${enc(cid)}/leads/${enc(leadId)}/message-history`);
  return listOf(r, 'history', 'data');
}

const isReply = (m) => /^reply/i.test(String(m.type ?? ''));

async function replyText(client, cid, leadId) {
  const h = (await history(client, cid, leadId)).filter(isReply);
  return plain(h.at(-1)?.email_body);
}

/** start = status START, stop = PAUSED (e gjithe fushata). Smartlead nis vetem nese fushata ka mailboxe te lidhura. */
export function campaignAction(client, raw, action) {
  const id = enc(raw.campaign_id);
  if (action === 'start') return client.post(`/campaigns/${id}/status`, { status: 'START' });
  if (action === 'stop') return client.post(`/campaigns/${id}/status`, { status: 'PAUSED' });
  throw Object.assign(new Error(`Smartlead nuk mbeshtet "${action}" (vetem start dhe stop = pause)`), { status: 400 });
}

/** Id e lead-it brenda fushates, sipas email-it (POST /campaigns/{id}/leads/filter -> leads[].email_lead.{id,email}). */
async function findLead(client, raw, personId) {
  const email = String(personId).toLowerCase();
  const r = await client.post(`/campaigns/${enc(raw.campaign_id)}/leads/filter`, { searchText: email, limit: 10 });
  const hit = listOf(r, 'leads').find((x) => lower(x.email_lead?.email) === email);
  if (!hit) throw Object.assign(new Error(`Smartlead: nuk ka lead ${email} ne kete fushate`), { status: 404 });
  return { email, leadId: hit.email_lead.id };
}

/** Biseda live: mesazhet me id=message_id, direction=SENT|REPLY dhe body_text (HTML i hequr), plus history origjinale. */
export async function getThread(client, raw, personId) {
  const { email, leadId } = await findLead(client, raw, personId);
  const h = await history(client, raw.campaign_id, leadId);
  const messages = h.map((m, i) => ({ id: first(m.message_id, m.stats_id, String(i)), direction: String(m.type ?? '').toLowerCase(), from: m.from ?? null, to: m.to ?? null,
    subject: m.subject ?? null, sent_at: iso(m.time), body_text: plain(m.email_body), stats_id: m.stats_id ?? null }));
  return { person_id: email, lead_id: leadId, messages, history: h };
}

const html = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\r?\n/g, '<br>\n');

/** POST /campaigns/{id}/reply-email-thread {email_stats_id, email_body, to_email, reply_message_id}: i pergjigjemi mesazhit te fundit te lead-it (SUPOZIM: stats_id i mesazhit REPLY). */
export async function reply(client, raw, personId, bodyText) {
  const { email, leadId } = await findLead(client, raw, personId);
  const h = await history(client, raw.campaign_id, leadId);
  const last = h.filter(isReply).at(-1) ?? h.at(-1);
  if (!last?.stats_id) throw Object.assign(new Error(`Smartlead: nuk ka mesazh per t'i pergjigjur ${email}`), { status: 404 });
  return client.post(`/campaigns/${enc(raw.campaign_id)}/reply-email-thread`, {
    email_stats_id: last.stats_id, email_body: html(bodyText), to_email: email, reply_message_id: last.message_id ?? undefined, add_signature: true,
  });
}

// ---- Import (fushate e re nga lead-et tona, e lene DRAFTED) ----

const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 2000);
const KEY_OK = /^\w{1,64}$/;

/** {{firstName}} / {{company}} (si te ColdRig) -> variablat vendase te Smartlead; cdo {{celes}} tjeter = fushe custom e lead-it. */
export const mapVars = (t) => String(t).replace(/\{\{\s*firstName\s*\}\}/g, '{{first_name}}').replace(/\{\{\s*company\s*\}\}/g, '{{company_name}}');

/**
 * `sequence` = [{subject?, body, delay_days}]: hapi 1 duhet subject pa "Re:", delay_days 0..60, deri ne 10 hapa.
 * Opsionale: timezone + send_window {start_hour,end_hour,days} (POST /schedule), email_account_ids (mailboxet e Smartlead qe i bashkengjiten fushates),
 * unsubscribe_text. Pa email_account_ids fushata mbetet pa mailboxe: lidhen te Smartlead para start.
 */
export function importOptions(args) {
  const seq = args.sequence;
  if (!Array.isArray(seq) || seq.length < 1 || seq.length > 10) throw Object.assign(new Error('Smartlead: sequence kerkohet (1-10 hapa)'), { status: 400 });
  const sequence = seq.map((s, i) => {
    const subject = s.subject === undefined || s.subject === null || s.subject === '' ? undefined : String(s.subject);
    const body = String(s.body ?? '');
    const delayDays = Number(s.delay_days ?? s.delayDays ?? (i === 0 ? 0 : NaN));
    const bad = (m) => Object.assign(new Error(`Smartlead: hapi ${i + 1}: ${m}`), { status: 400 });
    if (body === '' || body.length > 20000) throw bad('body kerkohet (1-20000 shkronja)');
    if (!Number.isInteger(delayDays) || delayDays < 0 || delayDays > 60) throw bad('delay_days kerkohet (numer i plote 0-60)');
    if (i === 0 && (subject === undefined || /^re:/i.test(subject.trim()))) throw bad('subject kerkohet dhe nuk fillon me "Re:"');
    if (subject !== undefined && (subject.length > 300 || /[\r\n\t]/.test(subject))) throw bad('subject: nje rresht, deri 300 shkronja');
    return { step: i + 1, ...(subject === undefined ? {} : { subject }), body, delayDays };
  });
  const w = args.send_window ?? args.sendWindow;
  const hh = (v, d) => { const n = Number(v ?? d); return `${String(Number.isInteger(n) && n >= 0 && n <= 23 ? n : d).padStart(2, '0')}:00`; };
  const sendWindow = w && typeof w === 'object' ? { startHour: hh(w.start_hour ?? w.startHour, 8), endHour: hh(w.end_hour ?? w.endHour, 16), days: Array.isArray(w.days) ? w.days.map(Number).filter((d) => d >= 0 && d <= 6) : [1, 2, 3, 4, 5] } : undefined;
  const ids = args.email_account_ids;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((x) => !Number.isInteger(Number(x))))) throw Object.assign(new Error('Smartlead: email_account_ids = lista numrash'), { status: 400 });
  return {
    sequence, timezone: args.timezone ? String(args.timezone) : undefined, sendWindow,
    emailAccountIds: ids?.length ? ids.map(Number) : undefined, unsubscribeText: args.unsubscribe_text ? String(args.unsubscribe_text).slice(0, 500) : undefined,
  };
}

/** Lead-i yne -> lead_list i Smartlead: fushat e njohura + custom_fields per cdo kolone te CSV-se (ashtu {{job_title}}, {{country}} dalin si variabla). */
export function leadInput(l) {
  const custom = {};
  const put = (k, v) => { const s = oneLine(v); if (s !== '' && KEY_OK.test(k) && Object.keys(custom).length < 50) custom[k] = s; };
  for (const k of ['job_title', 'company_domain', 'linkedin_url', 'country']) put(k, l[k]);
  for (const [k, v] of Object.entries(l.extra ?? {})) put(k, v);
  const out = { email: l.email, first_name: oneLine(l.first_name).slice(0, 200), last_name: oneLine(l.last_name).slice(0, 200), company_name: oneLine(l.company_name).slice(0, 200) };
  if (l.company_domain) out.website = oneLine(l.company_domain);
  if (l.linkedin_url) out.linkedin_profile = oneLine(l.linkedin_url);
  if (l.country) out.location = oneLine(l.country);
  if (Object.keys(custom).length > 0) out.custom_fields = custom;
  return out;
}

/** Trupi i POST /campaigns/{id}/sequences. Hapat e tjere pa subject = e njejta fije (Smartlead: subject bosh = Re: i hapit 1). */
export function sequenceBody(options) {
  return {
    sequences: options.sequence.map((s) => ({
      seq_number: s.step, subject: s.step === 1 ? mapVars(s.subject) : '', email_body: html(mapVars(s.body)),
      seq_delay_details: { delay_in_days: s.delayDays, delayInDays: s.delayDays },
    })),
  };
}

/** stop_lead_settings = REPLY_TO_AN_EMAIL gjithmone; ndjekja e hapjeve/klikimeve fiket (nuk preket kurre ndjekja e pergjigjeve). */
export function settingsBody(options) {
  const body = { stop_lead_settings: 'REPLY_TO_AN_EMAIL', track_settings: ['DONT_TRACK_EMAIL_OPEN', 'DONT_TRACK_LINK_CLICK'], add_unsubscribe_tag: true };
  if (options.unsubscribeText) body.unsubscribe_text = options.unsubscribeText;
  return body;
}

export function scheduleBody(options) {
  const w = options.sendWindow;
  if (!options.timezone && !w) return null;
  return { timezone: options.timezone ?? 'UTC', days_of_the_week: w?.days ?? [1, 2, 3, 4, 5], start_hour: w?.startHour ?? '08:00', end_hour: w?.endHour ?? '16:00', min_time_btw_emails: 3 };
}

export const campaignKey = (cid) => stableId(`smartlead/${cid}`);

/** Krijon fushaten (DRAFTED), sekuencen, rregullimet, mailboxet opsionale dhe lead-et; hap pas hapi, i rifillueshem (progress te `progress`). */
export async function buildCampaign(client, imp, options, leads, progress, save) {
  let cid = progress.campaignId;
  if (!cid) {
    // Create nuk ka Idempotency-Key: pas nje rrezimi gjejme fushaten e DRAFTED me te njejtin emer ne vend qe ta krijojme dy here.
    const name = String(imp.name).slice(0, 200);
    const found = listOf(await client.get('/campaigns', { name }), 'campaigns', 'data').find((c) => c.name === name && status(c) === 'DRAFTED');
    const made = found ?? await client.post('/campaigns/create', { name });
    cid = String(made.id);
    progress.campaignId = cid;
    await save(progress);
  }
  const id = enc(cid);
  if (!progress.sequence) { await client.post(`/campaigns/${id}/sequences`, sequenceBody(options)); progress.sequence = true; await save(progress); }
  if (!progress.settings) { await client.post(`/campaigns/${id}/settings`, settingsBody(options)); progress.settings = true; await save(progress); }
  const sched = scheduleBody(options);
  if (sched && !progress.schedule) { await client.post(`/campaigns/${id}/schedule`, sched); progress.schedule = true; await save(progress); }
  if (options.emailAccountIds && !progress.accounts) { await client.post(`/campaigns/${id}/email-accounts`, { email_account_ids: options.emailAccountIds }); progress.accounts = true; await save(progress); }
  for (let at = progress.leads ?? 0; at < leads.length; at += ADD_CHUNK) {
    await client.post(`/campaigns/${id}/leads`, { lead_list: leads.slice(at, at + ADD_CHUNK).map(leadInput), settings: { return_lead_ids: false, ...RESPECT_SUPPRESSION } });
    progress.leads = Math.min(at + ADD_CHUNK, leads.length);
    await save(progress);
  }
  return cid;
}

/* ---- Grepa e importit (shiko providers.js / imports.js): ofruesi e mban vete kodin e tij ---- */
const int = { type: 'integer' };
const str = { type: 'string' };

export const PROJECT = SMARTLEAD_PROJECT;
export const API_BASE = SMARTLEAD_BASE;
export const API_PATH = '/campaigns';
export const ACTION_DOC = 'start/stop = status START/PAUSED';
export const IMPORT_DOC = 'Smartlead: sequence = [{subject (hapi 1), body, delay_days}] si ColdRig (pa offer); {{firstName}}/{{company}} kthehen ne {{first_name}}/{{company_name}}, cdo kolone tjeter e CSV-se = {{kolona}}; opsionale email_account_ids (mailboxet e Smartlead), timezone, send_window, unsubscribe_text. Krijon DRAFTED me stop-on-reply ON (REPLY_TO_AN_EMAIL); nis me campaign_action start (kerkon mailboxe te lidhura).';
export const IMPORT_INPUT = {
  sequence: { type: 'array', description: 'Hapat e email-it', items: { type: 'object', properties: { subject: str, body: str, delay_days: int }, required: ['body'] } },
  timezone: { ...str, description: 'IANA, p.sh. Europe/Rome' },
  send_window: { type: 'object', description: 'Ne timezone: {start_hour, end_hour, days}', properties: { start_hour: int, end_hour: int, days: { type: 'array', items: int } } },
  email_account_ids: { type: 'array', description: 'Id e mailboxeve te Smartlead qe i bashkengjiten fushates', items: int },
  unsubscribe_text: { ...str, description: 'Teksti i cregjistrimit' },
};

/**
 * Smartlead: krijohet DRAFTED (nuk dergon asgje), ndaj nuk ka nevoje per pause; fushata nis vetem kur e nisim ne me start.
 * task_id mban id e fushates ne Smartlead, result.progress hapat e kryer (sekuenca, rregullimet, mailboxet, lead-et) qe nje rinisje te vazhdoje ku mbeti.
 * Vetem nje pergjigje e prere 4xx para krijimit i liron email-et; cdo gje tjeter i mban te rezervuara dhe provohet perseri.
 */
export async function runImport(db, imp, client, h) {
  const progress = JSON.parse(imp.result ?? '{}').progress ?? {};
  const save = (p) => h.setImport(db, imp.id, { result: { progress: p }, task_id: p.campaignId ?? null, ...(p.campaignId ? { campaign_id: campaignKey(p.campaignId), status: 'created_not_stopped' } : {}) });
  try {
    // stop-on-reply (REPLY_TO_AN_EMAIL) vendoset ne settingsBody, fushata mbetet DRAFTED
    const cid = await buildCampaign(client, imp, JSON.parse(imp.options ?? '{}'), JSON.parse(imp.leads), progress, save);
    return h.setImport(db, imp.id, { status: 'stopped', result: { progress, campaign: cid, drafted: true }, error: null });
  } catch (error) {
    if (!progress.campaignId && !h.isTransient(error)) {
      h.release(db, imp.id);
      return h.setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    }
    return h.setImport(db, imp.id, { status: progress.campaignId ? 'created_not_stopped' : 'queued', error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}
