/**
 * ColdRig (https://api.coldrig.dev, spec OpenAPI 0.3.0). Nje "account" = nje token ColdRig.
 * ColdRig NUK shkruan tekst: ne dergojme `offer` dhe `sequence` (subject/body per hap). Ai dergon nga
 * mailboxe te domeneve te ngjashme qe blen vete, shton futerin e cregjistrimit dhe e anashkalon cdo adrese
 * qe nje fushate tjeter e llogarise e ka derguar me te njejtin email te pare.
 *   fushate -> campaigns (id i panelit = stableId(campaignId), origjinali te raw.campaign_id),
 *   /leads me ngjarje -> contacts (person_id = email), interestStatus pozitiv -> hot_leads.
 * ColdRig nuk ka projekte: nje projekt sintetik per llogari mban fushatat.
 * Pergjigjet qe spec-u i lë "additionalProperties" (/account, /inbox, /threads) lexohen pa supozime te forta (SUPOZIM).
 */
import { tx } from './db.js';
import { mergeHotLeads } from './sync.js';
import { ACTIVE, clip, finishSync, first, later, listOf, lower, makeBearerClient, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const COLDRIG_BASE = 'https://api.coldrig.dev';
export const createClient = (key, opts) => makeBearerClient('ColdRig', COLDRIG_BASE, key, opts);

/** ID i projektit sintetik (ColdRig nuk ka projekte); i njejti per te gjitha llogarite, sepse tabelat ndahen sipas account_id. */
export const COLDRIG_PROJECT = stableId('coldrig/account');
const MAX_PAGES = 50; // 200 per faqe
const POSITIVE = new Set(['interested', 'meeting_booked']);

/** SUPOZIM GET /account: objekt i hapur; emri i organizates diku ne rrenje, plani si tekst ose {name}. */
export async function verify(client) {
  const a = await client.get('/account');
  const plan = first(typeof a?.plan === 'string' ? a.plan : a?.plan?.name, a?.planName, a?.billingState, a?.state, a?.status);
  return { org_name: first(a?.company, a?.organization?.name, a?.name, a?.email, a?.contactEmail) ?? 'ColdRig', plan };
}

/** SUPOZIM: `ts` te /leads eshte numer i plote; nese eshte nen 1e12 e marrim si sekonda unix, perndryshe milisekonda. */
const iso = (ts) => { const n = num(ts); return n === null ? null : new Date(n < 1e12 ? n * 1000 : n).toISOString(); };

async function pages(client, path, query, key) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await client.get(path, { ...query, limit: 200, cursor });
    out.push(...listOf(data, key));
    cursor = first(data?.nextCursor, data?.next_cursor);
    if (cursor === null) break;
  }
  return out;
}

const SENDING = ['running', 'active'];
function allowedActions(status) {
  const s = String(status ?? '').toLowerCase();
  if (SENDING.includes(s)) return ['stop'];
  if (s === 'paused') return ['start'];
  return [];
}

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 1, campaigns: 0, contacts: 0, hot: 0 };
  try {
    const acct = await client.get('/account').catch((e) => { errors.push(`account: ${e.message}`); return null; });
    const infra = await client.get('/infrastructure-status').catch((e) => { errors.push(`infrastructure: ${e.message}`); return null; });
    if (acct) db.prepare('UPDATE accounts SET billing=? WHERE id=?').run(JSON.stringify({ ...acct, infrastructure: infra }), account.id);
    const list = listOf(await client.get('/campaigns'), 'campaigns', 'data', 'items');
    // SUPOZIM /inbox: lista ne `threads` (ose `data`/`items`); cdo fije ka emailin e kontaktit dhe subject.
    const inbox = await pages(client, '/inbox', { include_nonreply: false }, 'threads').catch((e) => { errors.push(`inbox: ${e.message}`); return []; });
    const subjectOf = new Map();
    const textOf = new Map();
    const threadOf = new Map();
    for (const t of inbox) {
      const e = threadEmail(t);
      if (!e) continue;
      subjectOf.set(e, first(t.subject, t.latestSubject, subjectOf.get(e)));
      // SUPOZIM: teksti i pergjigjes ne snippet/preview/text/body te fijes (ose te mesazhit te fundit).
      textOf.set(e, first(clip(first(t.snippet, t.preview, t.text, t.body, t.lastMessage?.body, t.lastMessage?.text)), textOf.get(e)));
      threadOf.set(e, first(t.threadId, t.id));
    }
    const rows = [];
    const contacts = [];
    const hot = [];
    for (const c of list) {
      const cid = String(first(c.campaignId, c.id));
      const id = stableId(`coldrig/${cid}`);
      const res = await client.get(`/campaigns/${encodeURIComponent(cid)}/results`).catch((e) => { errors.push(`results ${cid}: ${e.message}`); return null; });
      const counts = { ...(c.counts ?? {}), ...(res ?? {}) };
      const status = first(c.status);
      rows.push({
        id, project_id: COLDRIG_PROJECT, name: first(c.name, cid), status, raw: { ...c, campaign_id: cid },
        analytics: { emails_sent: num(counts.sent) ?? 0, total_replies: num(first(counts.reply, counts.replied)) ?? 0, hot_leads: num(counts.positiveReplies) ?? 0,
          spend_usd: null, daily_budget_usd: null, leads_pool_used: num(counts.contacted), collected_leads_total: num(counts.contacts) },
        live_status: { label: status, detail: null, sending_now: ACTIVE.test(String(status ?? '')), allowed_actions: allowedActions(status) },
      });
      if ((num(counts.contacted) ?? num(counts.sent) ?? 0) === 0) continue;
      try {
        for (const l of await pages(client, '/leads', { campaign: cid, includeEvents: true }, 'leads')) {
          const email = lower(l.email);
          if (!email) continue;
          const ev = listOf(l.events);
          const sent = ev.filter((e) => e.type === 'sent');
          const replies = ev.filter((e) => e.type === 'reply');
          const lastSent = sent.reduce((t, e) => later(t, iso(e.ts)), null);
          const lastReply = replies.reduce((t, e) => later(t, iso(e.ts)), null);
          const interest = l.interestStatus && l.interestStatus !== 'none' ? l.interestStatus : null;
          // SUPOZIM: pret pergjigjen tone kur pergjigjja e fundit e tyre eshte pas email-it tone te fundit (pergjigjet tona nga paneli mund te mos jene ngjarje).
          const needs = replies.length > 0 && (lastSent === null || lastReply > lastSent) && !l.suppressed ? 1 : 0;
          contacts.push({ campaign: id, email, name: first(l.firstName), company: first(l.company), subject: subjectOf.get(email) ?? null, intent: interest, sent: sent.length, replies: replies.length,
            sentAt: lastSent, replyAt: lastReply, needs });
          if (POSITIVE.has(l.interestStatus)) {
            const at = first(iso(l.lastEventTs), lastReply, lastSent) ?? new Date().toISOString();
            // Email-i yne i vertete i pergjigjesit + teksti i pergjigjes: ne i shkruajme nga mailbox-i yne, jo nga ColdRig.
            let text = textOf.get(email) ?? null;
            if (text === null && threadOf.get(email)) text = await replyText(client, threadOf.get(email)).catch(() => null);
            hot.push({ person_id: email, campaign_id: id, became_hot_at: at, replied_at: lastReply ?? at, name: first(l.firstName), email, company_name: first(l.company),
              why_hot: text ?? l.interestStatus, note: clip(l.notes), raw: { ...l, reply_text: text } });
          }
        }
      } catch (e) {
        errors.push(`leads ${cid}: ${e.message}`);
      }
    }
    tx(db, () => {
      saveProject(db, account.id, COLDRIG_PROJECT, 'coldrig.dev', { id: COLDRIG_PROJECT, domain: 'coldrig.dev', note: 'ColdRig nuk ka projekte; projekt sintetik per fushatat' });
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

/** SUPOZIM GET /threads/{id}: `messages` me direction ("inbound"/"outbound") ose type; marrim tekstin e mesazhit te fundit hyres (ose te fundit). */
async function replyText(client, threadId) {
  const data = await client.get(`/threads/${encodeURIComponent(threadId)}`);
  const ms = listOf(data, 'messages', 'data', 'items');
  const inbound = ms.filter((m) => /^(in|reply|received)/i.test(String(first(m.direction, m.type, m.kind) ?? '')));
  const m = (inbound.length > 0 ? inbound : ms).at(-1);
  return clip(first(m?.text, m?.body, m?.bodyText, m?.snippet), 600);
}

/** start = resume, stop = pause (e gjithe fushata). Arkivimi nuk ekziston: ColdRig nuk fshin dhe nuk arkivon. */
export function campaignAction(client, raw, action) {
  const id = encodeURIComponent(raw.campaign_id);
  if (action === 'start') return client.post(`/campaigns/${id}/resume`);
  if (action === 'stop') return client.post(`/campaigns/${id}/pause`);
  throw Object.assign(new Error(`ColdRig nuk mbeshtet "${action}" (vetem start = resume dhe stop = pause)`), { status: 400 });
}

/** SUPOZIM: email-i i kontaktit te nje fije te inbox-it. */
const threadEmail = (t) => lower(first(t?.leadEmail, t?.email, t?.contactEmail, t?.from, t?.from_email, t?.lead?.email, t?.contact?.email));

/** ColdRig puna me id fijesh; ne e gjejme ne inbox sipas email-it te kontaktit (person_id), te filtruar me fushaten. */
async function findThread(client, raw, personId) {
  const email = String(personId).toLowerCase();
  const all = await pages(client, '/inbox', { campaign: raw.campaign_id }, 'threads');
  const t = all.find((x) => threadEmail(x) === email);
  const id = first(t?.threadId, t?.id);
  if (id === null) throw Object.assign(new Error(`ColdRig: nuk ka fije ne inbox per ${email} ne kete fushate`), { status: 404 });
  return String(id);
}

/** Biseda live: GET /threads/{id} (SUPOZIM: objekt i hapur me mesazhet brenda). */
export async function getThread(client, raw, personId) {
  const id = await findThread(client, raw, personId);
  const data = await client.get(`/threads/${encodeURIComponent(id)}`);
  return { person_id: String(personId).toLowerCase(), thread_id: id, ...(data && typeof data === 'object' && !Array.isArray(data) ? data : { messages: data }) };
}

/** POST /threads/{id}/reply {body}: tekst i thjeshte; pa Idempotency-Key, ColdRig e shmang te njejtin tekst brenda 10 minutave. */
export async function reply(client, raw, personId, bodyText) {
  const id = await findThread(client, raw, personId);
  return client.post(`/threads/${encodeURIComponent(id)}/reply`, { body: String(bodyText) });
}

// ---- Import (fushate e re nga lead-et tona) ----

const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 2000);
const KEY_OK = /^\w{1,64}$/;

/**
 * Pranon `sequence` si [{subject?, body, delay_days}] (edhe delayDays). Hapi 1 duhet subject pa "Re:",
 * delay_days 0..60, deri ne 10 hapa; numri i hapit vihet sipas renditjes. Kthen {offer, sequence, timezone, sendWindow, signature, listSource}.
 * Variablat ne tekst: {{firstName}} (first_name), {{company}} (company_name) dhe {{celes}} per cdo fushe tjeter te CSV-se (shiko leadInput).
 */
export function importOptions(args) {
  const offer = String(args.offer ?? '').trim();
  if (offer === '' || offer.length > 2000) throw Object.assign(new Error('ColdRig: offer kerkohet (1-2000 shkronja)'), { status: 400 });
  const seq = args.sequence;
  if (!Array.isArray(seq) || seq.length < 1 || seq.length > 10) throw Object.assign(new Error('ColdRig: sequence kerkohet (1-10 hapa)'), { status: 400 });
  const sequence = seq.map((s, i) => {
    const subject = s.subject === undefined || s.subject === null || s.subject === '' ? undefined : String(s.subject);
    const body = String(s.body ?? '');
    const delayDays = Number(s.delay_days ?? s.delayDays ?? (i === 0 ? 0 : NaN));
    const bad = (m) => Object.assign(new Error(`ColdRig: hapi ${i + 1}: ${m}`), { status: 400 });
    if (body === '' || body.length > 20000) throw bad('body kerkohet (1-20000 shkronja)');
    if (!Number.isInteger(delayDays) || delayDays < 0 || delayDays > 60) throw bad('delay_days kerkohet (numer i plote 0-60)');
    if (i === 0 && (subject === undefined || /^re:/i.test(subject.trim()))) throw bad('subject kerkohet dhe nuk fillon me "Re:"');
    if (subject !== undefined && (subject.length > 300 || /[\r\n\t]/.test(subject))) throw bad('subject: nje rresht, deri 300 shkronja');
    return { step: i + 1, ...(subject === undefined ? {} : { subject }), body, delayDays };
  });
  const w = args.send_window ?? args.sendWindow;
  const sendWindow = w && typeof w === 'object' ? Object.fromEntries([
    ['startHour', w.start_hour ?? w.startHour], ['endHour', w.end_hour ?? w.endHour], ['days', w.days],
  ].filter(([, v]) => v !== undefined && v !== null)) : undefined;
  return {
    offer, sequence, timezone: args.timezone ? String(args.timezone) : undefined,
    sendWindow: sendWindow && Object.keys(sendWindow).length > 0 ? sendWindow : undefined,
    signature: args.signature && typeof args.signature === 'object' ? args.signature : undefined,
    listSource: args.list_source ? String(args.list_source).slice(0, 500) : undefined,
  };
}

/** Lead-i yne -> LeadInput i ColdRig: firstName, company dhe vars (last_name, job_title, company_domain, country + kolonat e tjera te CSV-se). */
export function leadInput(l) {
  const vars = {};
  const put = (k, v) => { const s = oneLine(v); if (s !== '' && KEY_OK.test(k) && k !== 'firstName' && k !== 'company' && Object.keys(vars).length < 50) vars[k] = s; };
  for (const k of ['last_name', 'job_title', 'company_domain', 'linkedin_url', 'country']) put(k, l[k]);
  for (const [k, v] of Object.entries(l.extra ?? {})) put(k, v);
  return { email: l.email, firstName: oneLine(l.first_name).slice(0, 200), company: oneLine(l.company_name).slice(0, 200), vars };
}

/** Trupi i POST /campaigns. `previewOnly` nuk krijon asgje dhe nuk regjistron Idempotency-Key. */
export function launchBody(name, options, leads, { previewOnly = false } = {}) {
  const { offer, sequence, timezone, sendWindow, signature, listSource } = options;
  // stopOnReply ALWAYS true: kush pergjigjet nuk merr me asnje follow-up nga ColdRig; ne e marrim biseden nga mailbox-i yne.
  const body = { name: String(name).slice(0, 200), offer, leads: leads.map(leadInput), sequence, stopOnReply: true };
  for (const [k, v] of Object.entries({ timezone, sendWindow, signature, listSource })) if (v !== undefined) body[k] = v;
  if (previewOnly) body.previewOnly = true;
  return body;
}

/** Idempotency-Key i qendrueshem nga id e importit: i njejti importim, i njejti celes, edhe pas rinisjes. */
export const importKey = (imp) => `lead-marketing-import-${imp.id}-${imp.created_at}`;

/** 409 duplicate_campaign eshte pergjigje e prere (fushata e njejte ekziston); 409 tjeter = celesi ende ne ekzekutim. */
export const isRefusal = (e) => e.status === 409 && e.body?.code === 'duplicate_campaign';

export const campaignKey = (cid) => stableId(`coldrig/${cid}`);

/* ---- Grepa e importit (shiko providers.js / imports.js): ofruesi e mban vete kodin e tij ---- */
const int = { type: 'integer' };
const str = { type: 'string' };

export const PROJECT = COLDRIG_PROJECT;
export const API_BASE = COLDRIG_BASE;
export const API_PATH = '/account';
export const ACTION_DOC = 'start = resume, stop = pause, pa archive';
export const IMPORT_DOC = `ColdRig: ne dergojme offer (1-2000) dhe sequence = [{subject (vetem hapi 1, pa "Re:"; hapat e tjere e trashegojne), body, delay_days 0-60}], deri 10 hapa; project_id nuk duhet.
Variablat ne subject/body: {{firstName}} (first_name), {{company}} (company_name), {{last_name}}, {{job_title}}, {{company_domain}}, {{country}} dhe cdo kolone tjeter e CSV-se si {{emri_i_kolones}}; nje variabel duhet te kete vlere te cdo lead-i ose ColdRig e refuzon (400).
ColdRig dergon me stopOnReply ALWAYS ON (kush pergjigjet nuk merr follow-up; biseden e marrim nga mailbox-i yne) dhe shton vete futerin e cregjistrimit.
preview_only (vetem ColdRig): thirr ColdRig me previewOnly, kthen mostrat e renderuara (3 lead-et e pare), NUK cakton email dhe NUK regjistron import. Bej preview para cdo nisjeje te vertete.`;
export const IMPORT_INPUT = {
  offer: { ...str, description: 'Oferta, 1-2000 shkronja' },
  sequence: { type: 'array', description: 'Hapat e email-it', items: { type: 'object', properties: { subject: str, body: str, delay_days: int }, required: ['body'] } },
  timezone: { ...str, description: 'IANA, p.sh. Europe/Rome (parazgjedhja UTC)' },
  send_window: { type: 'object', description: 'Ne timezone: {start_hour 0-23, end_hour 0-23 (e perfshire), days [0=e diel..6]}; parazgjedhja 8-16 H-P', properties: { start_hour: int, end_hour: int, days: { type: 'array', items: int } } },
  signature: { type: 'object', description: 'Nenshkrimi {name, details, website, logoUrl}', properties: { name: str, details: str, website: str, logoUrl: str } },
  list_source: { ...str, description: 'Nga vjen lista (nje fjali)' },
  preview_only: { type: 'boolean', description: 'Vetem ColdRig: dry run, pa caktuar asgje' },
};

/** preview_only: i njejti filtër (e ben imports.js), `previewOnly: true`, pa Idempotency-Key (ColdRig nuk e regjistron preview-n). Kthen fushat shtese te pergjigjes. */
export async function previewImport(client, args, options, leads) {
  const preview = await client.post('/campaigns', launchBody(args.name, options, leads, { previewOnly: true }));
  return { coldrig: preview, samples: preview?.samples ?? [] };
}

/**
 * ColdRig: POST /campaigns krijon DHE aktivizon, ndaj menjehere e pauzojme (si Explee: nis kur e nisim ne me start = resume).
 * task_id mban campaignId te ColdRig, campaign_id id e panelit. Vetem nje pergjigje e prere (4xx, edhe duplicate_campaign) i liron email-et;
 * cdo gje e pasigurt i mban te rezervuara dhe provohet perseri me te njejtin Idempotency-Key.
 */
export async function runImport(db, imp, client, h) {
  let cid = imp.task_id;
  const transient = (e) => h.isTransient(e) && !isRefusal(e);
  const retry = async (fn) => { for (let i = 1; ; i += 1) { try { return await fn(); } catch (e) { if (!transient(e) || i >= 5) throw e; await h.sleep(Math.min(h.timing.pollMs * 2 ** i, 60_000)); } } };
  try {
    if (!cid) {
      const out = await retry(() => client.post('/campaigns', launchBody(imp.name, JSON.parse(imp.options ?? '{}'), JSON.parse(imp.leads)), { 'Idempotency-Key': importKey(imp) }));
      cid = out?.campaignId ? String(out.campaignId) : null;
      if (!cid) { h.release(db, imp.id); return h.setImport(db, imp.id, { status: 'empty', result: out ?? null, error: null }); }
      h.setImport(db, imp.id, { status: 'created_not_stopped', task_id: cid, campaign_id: campaignKey(cid), result: out, error: null });
    }
    // stopOnReply eshte gjithmone ne launchBody; fushata pauzohet menjehere (nuk dergon pa start)
    await retry(() => client.post(`/campaigns/${encodeURIComponent(cid)}/pause`));
    return h.setImport(db, imp.id, { status: 'stopped', error: null });
  } catch (error) {
    if (!cid && !transient(error)) {
      h.release(db, imp.id);
      return h.setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    }
    return h.setImport(db, imp.id, { status: cid ? 'created_not_stopped' : 'queued', error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}
