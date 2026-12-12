/**
 * Saleshandy (https://open-api.saleshandy.com/v1, spec OpenAPI 3.0 e publikuar te developer.saleshandy.com/openapi.json).
 * Nje "account" = nje API key Saleshandy (koka `x-api-key`, jo Bearer). Saleshandy dergon vetem email-in e pare dhe
 * follow-up-et nga mailbox-et e veta; sapo lead-i pergjigjet, biseden e marrim ne nga mailbox-i yne.
 *   sequence -> campaigns (id i panelit = stableId(sequenceId), origjinali te raw.sequence_id),
 *   Unibox (inbox i bashkuar) -> contacts (person_id = email i vertete i prospektit); sentiment pozitiv -> hot_leads.
 * Saleshandy nuk ka projekte: nje projekt sintetik per llogari mban sequence-t.
 * Pergjigjet qe spec-u i lë pa skeme ({} ne 200: unified-inbox, settings, schedules) lexohen pa supozime te forta; cdo SUPOZIM shenohet.
 * Pergjigjet kane formen {message, payload}; klienti kthen vetem `payload`.
 */
import { checkPath } from './explee.js';
import { tx } from './db.js';
import { mergeHotLeads } from './sync.js';
import { VendorError, clip, finishSync, first, listOf, lower, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const SALESHANDY_BASE = 'https://open-api.saleshandy.com/v1';

/** Klient i hollë: celesi dergohet vetem te `base` ne koken x-api-key; kthen `payload`; {error:true} ne trup = gabim edhe me HTTP 200. */
export function createClient(apiKey, { fetchImpl = fetch, timeoutMs = 90_000 } = {}) {
  async function request(method, p, { query, body, headers } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    // Rruget jane te formes /v1/...; baza mban vetem /v1, ndaj e heqim parashtesen nese vjen nga explee_request.
    const res = await fetchImpl(`${SALESHANDY_BASE}${checkPath(p.replace(/^\/v1(?=\/)/, ''))}${qs.size > 0 ? `?${qs}` : ''}`, {
      method,
      headers: { 'x-api-key': apiKey, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = text;
    try { data = text === '' ? null : JSON.parse(text); } catch { /* mbaj tekstin */ }
    if (!res.ok || data?.error === true) throw new VendorError('Saleshandy', res.ok ? 400 : res.status, data);
    return data !== null && typeof data === 'object' && !Array.isArray(data) && 'payload' in data ? data.payload : data;
  }
  return {
    request,
    get: (p, query) => request('GET', p, { query }),
    post: (p, body, headers) => request('POST', p, { body: body ?? {}, headers }),
  };
}

/** ID i projektit sintetik (Saleshandy nuk ka projekte). */
export const SALESHANDY_PROJECT = stableId('saleshandy/account');
export const campaignKey = (sid) => stableId(`saleshandy/${sid}`);
const PAGE = 100;
const MAX_PAGES = 50;
const POSITIVE_KEYS = new Set(['interested', 'meeting_booked', 'closed']);
// Pergjigje qe nuk kerkojne pergjigjen tone: jo i interesuar, mos kontakto, jashte zyres.
const NO_REPLY_NEEDED = new Set(['not_interested', 'do_not_contact', 'out_of_office']);
const AUTO_SUBJECT = /auto.?reply|automatic|out of office|delivery status|undeliverable|unsubscribe|mailer-daemon/i;

/** GET /sequences prove celesin (401 = gabim); GET /credits (SUPOZIM: mund te jete vetem per enrichment) jep planin kur ekziston. */
export async function verify(client) {
  await client.get('/sequences', { page: 1, pageSize: 1 });
  const credits = await client.get('/credits').catch(() => null);
  const total = num(credits?.totalCredits);
  return { org_name: 'Saleshandy', plan: total === null ? null : `${total} kredite` };
}

async function pagesOf(fetchPage, pick) {
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const items = pick(await fetchPage(page));
    out.push(...items);
    if (items.length < PAGE) break;
  }
  return out;
}

const sequences = (client) => pagesOf((page) => client.get('/sequences', { page, pageSize: PAGE }), (d) => listOf(d, 'sequences', 'data', 'items'));

/** SUPOZIM: koha ne ISO ose milisekonda; cdo gje tjeter null. */
const iso = (v) => { if (v === null || v === undefined || v === '') return null; const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
const stripHtml = (h) => (typeof h === 'string' ? h.replace(/<(br|\/p|\/div)\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&') : null);

// ---- Unibox (SUPOZIM: forma e pergjigjes nuk eshte e dokumentuar) ----
const threadId = (t) => first(t?.emailThreadId, t?.threadId, t?.id);
const threadEmail = (t) => lower(first(t?.prospect?.email, t?.prospectEmail, t?.contact?.email, t?.contactEmail, t?.email, t?.fromEmail, t?.from?.email, typeof t?.from === 'string' ? t.from : null));
const threadCategory = (t) => String(first(t?.category?.key, t?.categoryKey, typeof t?.category === 'string' ? t.category : null, t?.outcome?.key, typeof t?.outcome === 'string' ? t.outcome : null) ?? '').toLowerCase();
const isPositive = (t) => POSITIVE_KEYS.has(threadCategory(t)) || /^(positive|1)$/i.test(String(first(t?.sentiment, t?.category?.sentiment) ?? ''));
const threadText = (t) => clip(stripHtml(first(t?.snippet, t?.preview, t?.lastEmail?.content, t?.lastEmail?.body, t?.content, t?.body, t?.lastMessage?.content)), 600);

const inboxPage = (client, body) => client.post('/unified-inbox/emails', { limit: PAGE, owners: [], ...body });
const threadsOf = (d) => listOf(d, 'emails', 'threads', 'data', 'items', 'rows');

/** SUPOZIM: GET /unified-inbox/emails/{id} kthen mesazhet ne emails/messages me content/body; marrim te fundit (preferohet hyrja). */
async function replyText(client, id) {
  const data = await client.get(`/unified-inbox/emails/${encodeURIComponent(id)}`);
  const ms = listOf(data, 'emails', 'messages', 'data', 'items');
  const inbound = ms.filter((m) => /^(in|reply|received)/i.test(String(first(m.direction, m.type, m.kind) ?? '')) || m.isReply === true);
  const m = (inbound.length > 0 ? inbound : ms).at(-1);
  return clip(stripHtml(first(m?.content, m?.body, m?.text, m?.snippet)), 600);
}

function allowedActions(active) { return active ? ['stop'] : ['start']; }

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 1, campaigns: 0, contacts: 0, hot: 0 };
  try {
    const list = await sequences(client);
    const rows = [];
    const contacts = [];
    const hot = [];
    for (const s of list) {
      const sid = String(s.id);
      const id = campaignKey(sid);
      const st = await client.post('/analytics/stats', { sequenceId: sid }).catch((e) => { errors.push(`stats ${sid}: ${e.message}`); return null; });
      const p = listOf(st?.prospects)[0] ?? {};
      const total = num(st?.emails?.total) ?? 0;
      const es = st?.emails?.status ?? {};
      // SUPOZIM: statuset scheduled/failed nuk jane te derguara; gjithe te tjerat po.
      const sent = Math.max(0, total - (num(es.scheduled) ?? 0) - (num(es.failed) ?? 0));
      const replied = num(p.replied) ?? num(es.replied) ?? 0;
      const interested = (num(p.interested) ?? 0) + (num(p.meetingBooked) ?? 0);
      const active = s.active === true;
      rows.push({
        id, project_id: SALESHANDY_PROJECT, name: first(s.title, s.name, s.sequenceName, sid), status: active ? 'active' : 'paused', raw: { ...s, sequence_id: sid },
        analytics: { emails_sent: sent, total_replies: replied, hot_leads: interested, spend_usd: null, daily_budget_usd: null,
          leads_pool_used: num(p.contacted), leads_pool_pending: num(p.notContacted), collected_leads_total: num(p.total) },
        live_status: { label: active ? 'active' : 'paused', detail: null, sending_now: active, allowed_actions: allowedActions(active) },
      });
      if (replied === 0) continue;
      try {
        for (const t of await pagesOf((page) => inboxPage(client, { page, sequenceIds: [sid] }), threadsOf)) {
          const email = threadEmail(t);
          if (!email) continue;
          const cat = threadCategory(t);
          const subject = first(t.subject, t.latestSubject);
          const needs = NO_REPLY_NEEDED.has(cat) || AUTO_SUBJECT.test(String(subject ?? '')) ? 0 : 1;
          const at = first(iso(first(t.lastEmailAt, t.lastReplyAt, t.receivedAt, t.updatedAt, t.createdAt)));
          const name = first(t.prospect?.firstName && `${t.prospect.firstName} ${t.prospect.lastName ?? ''}`.trim(), t.prospectName, t.name);
          // Numri i email-eve tane per prospekt nuk jepet nga Unibox: 1 e derguar + 1 pergjigje si minimum (SUPOZIM).
          contacts.push({ campaign: id, email, name, company: first(t.prospect?.company, t.company), subject, intent: cat || null, sent: 1, replies: 1, sentAt: null, replyAt: at, needs });
          if (isPositive(t)) {
            let text = threadText(t);
            if (text === null && threadId(t)) text = await replyText(client, threadId(t)).catch(() => null);
            hot.push({ person_id: email, campaign_id: id, became_hot_at: at ?? new Date().toISOString(), replied_at: at, name, email, company_name: first(t.prospect?.company, t.company),
              why_hot: text ?? cat ?? 'positive', raw: { ...t, reply_text: text } });
          }
        }
      } catch (e) {
        errors.push(`inbox ${sid}: ${e.message}`);
      }
    }
    tx(db, () => {
      saveProject(db, account.id, SALESHANDY_PROJECT, 'saleshandy.com', { id: SALESHANDY_PROJECT, domain: 'saleshandy.com', note: 'Saleshandy nuk ka projekte; projekt sintetik per sequence-t' });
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

/** start = resume, stop = pause per sequence. SUPOZIM: sequenceIds merr ID-te e hash-uara (tekst) si ne shembujt, jo numra. Pa archive. */
export async function campaignAction(client, raw, action) {
  if (action !== 'start' && action !== 'stop') throw Object.assign(new Error(`Saleshandy nuk mbeshtet "${action}" (vetem start = resume dhe stop = pause)`), { status: 400 });
  const out = await setStatus(client, raw.sequence_id, action === 'start' ? 'resume' : 'pause');
  if (num(out?.success) === 0 && (num(out?.failed) ?? 0) > 0) throw Object.assign(new Error(`Saleshandy nuk e ${action === 'start' ? 'nisi' : 'pauzoi'} sequence-n ${raw.sequence_id}`), { status: 502 });
  return out;
}

export const setStatus = (client, sequenceId, status) => client.post('/sequences/status', { sequenceIds: [String(sequenceId)], status });

/** Fija e Unibox per nje email prospekti, brenda sequence-s (SUPOZIM: `search` filtron me email). */
async function findThread(client, raw, personId) {
  const email = String(personId).toLowerCase();
  const all = await pagesOf((page) => inboxPage(client, { page, sequenceIds: [raw.sequence_id], search: email }), threadsOf);
  const id = threadId(all.find((t) => threadEmail(t) === email));
  if (id === null) throw Object.assign(new Error(`Saleshandy: nuk ka fije ne Unibox per ${email} ne kete sequence`), { status: 404 });
  return String(id);
}

/** Biseda live: GET /unified-inbox/emails/{emailThreadId} (SUPOZIM: objekt i hapur me mesazhet brenda). */
export async function getThread(client, raw, personId) {
  const id = await findThread(client, raw, personId);
  const data = await client.get(`/unified-inbox/emails/${encodeURIComponent(id)}`);
  return { person_id: String(personId).toLowerCase(), thread_id: id, ...(data && typeof data === 'object' && !Array.isArray(data) ? data : { messages: data }) };
}

/**
 * API ka POST /unified-inbox/emails/reply, por do te dergonte nga mailbox-i i Saleshandy; ne i pergjigjemi vetem nga mailbox-i yne,
 * ndaj e refuzojme qarte dhe nuk dergojme asgje.
 */
export function reply() {
  throw Object.assign(new Error('Saleshandy: pergjigjet behen nga mailbox-i yne (jo nga mailbox-i i Saleshandy); merr biseden me get_thread dhe pergjigju me email nga mailbox-i yne'), { status: 400 });
}

// ---- Import (sequence i ri nga lead-et tona) ----

const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 2000);
const KEY_OK = /^\w{1,64}$/;

/** Fushat tona -> emri i fushes ne Saleshandy (etiketa e fushes; shiko "Import with field name"). Fushat e tjera te CSV-se behen fusha tekst me emrin e kolones. */
const FIELD_LABEL = { last_name: 'Last Name', job_title: 'Job Title', company_domain: 'Company Domain', linkedin_url: 'LinkedIn', country: 'Country' };
// Variablat ne tekstin tone (te njejta me ColdRig) -> sintaksa e Saleshandy: {{firstName}} dhe {{companyName}} jane ne shembujt e dokumentimit, te tjerat {{Etiketa}}.
const VAR_MAP = { firstName: 'firstName', company: 'companyName', last_name: 'Last Name', job_title: 'Job Title', company_domain: 'Company Domain', linkedin_url: 'LinkedIn', country: 'Country' };
export const toVars = (text) => String(text).replace(/\{\{\s*([\w]+)\s*\}\}/g, (all, k) => (VAR_MAP[k] ? `{{${VAR_MAP[k]}}}` : KEY_OK.test(k) ? `{{${k}}}` : all));

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Saleshandy pret HTML: teksti i thjeshte behet paragrafe (<p>), rresht i ri = <br>; HTML i dhene nga ne mbetet. */
export const toHtml = (body) => (/<\/?[a-z][^>]*>/i.test(body) ? body
  : body.trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join(''));

/**
 * Pranon `sequence` si [{subject?, body, delay_days}] (edhe delayDays): hapi 1 kerkon subject pa "Re:", delay_days i hapave 2+ eshte 1..60
 * (cdo dite ka vetem nje email), deri ne 10 hapa. `offer` nuk perdoret nga Saleshandy (nuk shkruan tekst); pranohet por injorohet.
 * absoluteDays = dita 1 per hapin 1, pastaj shuma e vonesave. Hapat pa subject trashegojne subjectin e hapit 1 (SUPOZIM: ne te njejten fije).
 * Opsionale: email_account_ids (mailbox-et e Saleshandy per kete sequence; parazgjedhja: mailbox-i i parazgjedhur i llogarise), schedule_id, verify_prospects.
 */
export function importOptions(args) {
  const seq = args.sequence;
  if (!Array.isArray(seq) || seq.length < 1 || seq.length > 10) throw Object.assign(new Error('Saleshandy: sequence kerkohet (1-10 hapa)'), { status: 400 });
  let day = 0;
  const sequence = seq.map((s, i) => {
    const bad = (m) => Object.assign(new Error(`Saleshandy: hapi ${i + 1}: ${m}`), { status: 400 });
    const body = String(s.body ?? '');
    if (body === '' || body.length > 20000) throw bad('body kerkohet (1-20000 shkronja)');
    const delay = Number(s.delay_days ?? s.delayDays ?? (i === 0 ? 0 : NaN));
    if (i > 0 && (!Number.isInteger(delay) || delay < 1 || delay > 60)) throw bad('delay_days kerkohet (numer i plote 1-60)');
    const subject = s.subject === undefined || s.subject === null || s.subject === '' ? undefined : String(s.subject);
    if (i === 0 && (subject === undefined || /^re:/i.test(subject.trim()))) throw bad('subject kerkohet dhe nuk fillon me "Re:"');
    if (subject !== undefined && (subject.length > 300 || /[\r\n\t]/.test(subject))) throw bad('subject: nje rresht, deri 300 shkronja');
    day += i === 0 ? 1 : delay;
    return { absoluteDays: day, subject: subject === undefined ? undefined : toVars(subject), body: toHtml(toVars(body)) };
  });
  for (const s of sequence) s.subject ??= sequence[0].subject;
  const ids = args.email_account_ids;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string' || x === ''))) throw Object.assign(new Error('Saleshandy: email_account_ids duhet te jete liste tekstesh'), { status: 400 });
  return {
    sequence, emailAccountIds: ids && ids.length > 0 ? ids : undefined, scheduleId: args.schedule_id ? String(args.schedule_id) : undefined, verifyProspects: args.verify_prospects === true,
  };
}

/** Lead-i yne -> rresht per import-with-field-name (celesat = etiketat e fushave te Saleshandy). */
export function prospectRow(l) {
  const row = { 'First Name': oneLine(l.first_name).slice(0, 200), Email: l.email, Company: oneLine(l.company_name).slice(0, 200) };
  for (const [k, label] of Object.entries(FIELD_LABEL)) { const v = oneLine(l[k]); if (v !== '') row[label] = v; }
  for (const [k, v] of Object.entries(l.extra ?? {})) { const s = oneLine(v); if (s !== '' && KEY_OK.test(k) && !(k in row) && Object.keys(row).length < 60) row[k] = s; }
  return row;
}

/** POST /sequences: titulli yne; sequence-i krijohet aktiv por pa hapa e pa prospekte, prandaj pauzohet menjehere pas krijimit. */
export async function createSequence(client, name, options) {
  const out = await client.post('/sequences', { title: String(name).slice(0, 200), ...(options.emailAccountIds ? { emailAccountIds: options.emailAccountIds } : {}), ...(options.scheduleId ? { scheduleId: options.scheduleId } : {}) });
  return first(out?.id, out?.sequence?.id);
}

const UNSUBSCRIBE = 'If you\'d prefer not to receive email from me, <a href="{{link}}" target="_blank">Unsubscribe here</a>.';
/**
 * PATCH /sequences/{id}/settings: kodi 3 "Mark as finished" = "1" (stop-on-reply, GJITHMONE), kodi 1 = linku i cregjistrimit (nje nga tre fragmentet e lejuara),
 * kodet 4 dhe 5 = "0" (pa gjurmim klikimesh/hapjesh). SUPOZIM: elementi eshte {code, value}; skema liston vetem `value`, kodet jane ne tabelen e pershkrimit.
 */
export function applySettings(client, sequenceId) {
  return client.request('PATCH', `/sequences/${encodeURIComponent(sequenceId)}/settings`, {
    body: { settings: [{ code: 3, value: '1' }, { code: 1, value: UNSUBSCRIBE }, { code: 4, value: '0' }, { code: 5, value: '0' }] },
  });
}

/** POST /sequences/{id}/steps: hap Email me nje variant {subject, content}. Kthen id e hapit. */
export async function addStep(client, sequenceId, step) {
  const out = await client.post(`/sequences/${encodeURIComponent(sequenceId)}/steps`, {
    type: 'Email', absoluteDays: step.absoluteDays, variants: [{ payload: { subject: step.subject, content: step.body } }],
  });
  return first(out?.id, out?.step?.id);
}

/** Fushat e CSV-se qe Saleshandy nuk i njeh krijohen si fusha tekst (GET /fields?systemFields=true, pastaj POST /fields per cdo te munguar). */
export async function ensureFields(client, rows) {
  const need = new Set(rows.flatMap((r) => Object.keys(r)));
  const have = new Set(listOf(await client.get('/fields', { systemFields: true }), 'fields', 'data').map((f) => String(f.label ?? '').toLowerCase()));
  for (const label of need) if (!have.has(label.toLowerCase())) await client.post('/fields', { label, fieldType: 'text' });
}

/** POST /sequences/prospects/import-with-field-name: lead-et hyjne ne hapin 1. Kthen requestId (importi eshte asinkron). conflictAction noUpdate: prospekti ekzistues nuk mbishkruhet. */
export async function importProspects(client, stepId, leads, options) {
  const out = await client.post('/sequences/prospects/import-with-field-name', {
    prospectList: leads.map(prospectRow), stepId, verifyProspects: options.verifyProspects === true, conflictAction: 'noUpdate',
  });
  return first(out?.requestId, out?.id);
}

/** GET /prospects/import-status/{requestId}: {isCompleted, failedProspectsURL|reportURL}. */
export async function importStatus(client, requestId) {
  const out = await client.get(`/prospects/import-status/${encodeURIComponent(requestId)}`);
  return { done: out?.isCompleted === true, report: first(out?.failedProspectsURL, out?.reportURL) };
}

/* ---- Grepa e importit (shiko providers.js / imports.js): ofruesi e mban vete kodin e tij ---- */
const int = { type: 'integer' };
const str = { type: 'string' };

export const PROJECT = SALESHANDY_PROJECT;
export const API_BASE = SALESHANDY_BASE;
export const API_PATH = '/sequences';
export const ACTION_DOC = 'start = resume, stop = pause, pa archive';
export const IMPORT_DOC = 'Saleshandy: ne dergojme sequence = [{subject (vetem hapi 1, pa "Re:"; hapat e tjere e trashegojne), body, delay_days (hapat 2+: 1-60; hapi 1 del dite 1)}], deri 10 hapa; krijon sequence te pauzuar (stop-on-reply ALWAYS ON, linku i cregjistrimit i vendosur, pa gjurmim hapjesh/klikimesh), nis me campaign_action start; opsionale email_account_ids (mailbox-et e Saleshandy), schedule_id, verify_prospects; offer injorohet; pa preview_only. Mailbox-et e blera nga Saleshandy dergojne vetem email-in e pare dhe follow-up-et; pergjigjet ne i bejme nga mailbox-i yne. Variablat si te ColdRig; ne Saleshandy {{firstName}}, {{companyName}} dhe {{Etiketa}} per fushat e tjera (fushat e munguara krijohen vete).';
export const IMPORT_INPUT = {
  sequence: { type: 'array', description: 'Hapat e email-it', items: { type: 'object', properties: { subject: str, body: str, delay_days: int }, required: ['body'] } },
  email_account_ids: { type: 'array', items: str, description: 'ID-te e mailbox-eve te ofruesit (Saleshandy: parazgjedhja mailbox-i i parazgjedhur)' },
  schedule_id: { ...str, description: 'Vetem Saleshandy: ID e orarit' },
  verify_prospects: { type: 'boolean', description: 'Vetem Saleshandy: verifiko email-et gjate importit' },
};

/**
 * Saleshandy: krijon sequence-n (aktiv por bosh), e pauzon MENJEHERE, vendos stop-on-reply (kodi 3 = "1", te applySettings), shton hapat, krijon fushat e munguara,
 * importon lead-et ne hapin 1 dhe pret importin asinkron. Cdo faze ruhet te `result` (sequence te task_id), ndaj nje riprovim vazhdon aty ku mbeti
 * dhe nuk krijon hap/sequence te dyte. Gabim i prere (4xx) para importit te prospekteve i liron email-et; pas tij mbeten te rezervuara.
 */
export async function runImport(db, imp, client, h) {
  const opts = JSON.parse(imp.options ?? '{}');
  const leads = JSON.parse(imp.leads);
  const st = { steps: [], ...JSON.parse(imp.result ?? 'null') };
  let sid = imp.task_id;
  const save = (fields = {}) => h.setImport(db, imp.id, { status: 'created_not_stopped', result: st, error: null, ...fields });
  const retry = async (fn) => { for (let i = 1; ; i += 1) { try { return await fn(); } catch (e) { if (!h.isTransient(e) || i >= 5) throw e; await h.sleep(Math.min(h.timing.pollMs * 2 ** i, 60_000)); } } };
  try {
    if (!sid) {
      sid = await retry(() => createSequence(client, imp.name, opts));
      if (!sid) { h.release(db, imp.id); return h.setImport(db, imp.id, { status: 'empty', error: null }); }
      sid = String(sid);
      save({ task_id: sid, campaign_id: campaignKey(sid) });
    }
    if (!st.paused) { await retry(() => setStatus(client, sid, 'pause')); st.paused = true; save(); }
    if (!st.settings) { await retry(() => applySettings(client, sid)); st.settings = true; save(); }
    while (st.steps.length < opts.sequence.length) {
      const stepId = await retry(() => addStep(client, sid, opts.sequence[st.steps.length]));
      if (!stepId) throw Object.assign(new Error('Saleshandy nuk ktheu id per hapin e krijuar'), { status: 502 });
      st.steps.push(String(stepId)); save();
    }
    if (!st.request_id) {
      const rows = leads.map(prospectRow);
      await retry(() => ensureFields(client, rows));
      st.request_id = String(await retry(() => importProspects(client, st.steps[0], leads, opts)));
      save();
    }
    if (!st.imported) {
      const deadline = Date.now() + h.timing.pollLimitMs;
      for (;;) {
        const r = await retry(() => importStatus(client, st.request_id));
        if (r.done) { st.imported = true; st.report_url = r.report ?? null; break; }
        if (Date.now() > deadline) throw Object.assign(new Error(`Importi ${st.request_id} ende pa mbaruar pas 15 min, provohet perseri`), { status: 504 });
        await h.sleep(h.timing.pollMs);
      }
    }
    await retry(() => setStatus(client, sid, 'pause')); // sigurim: sequence-i mbetet i pauzuar derisa ta nisim me start
    return h.setImport(db, imp.id, { status: 'stopped', result: st, error: null });
  } catch (error) {
    if (!h.isTransient(error) && !st.request_id) {
      h.release(db, imp.id);
      return h.setImport(db, imp.id, { status: 'failed', result: st, error: `${error.message}${sid ? ` (sequence ${sid} mbetet bosh e pauzuar te Saleshandy)` : ''}`.slice(0, 2000) });
    }
    return h.setImport(db, imp.id, { status: sid ? 'created_not_stopped' : 'queued', result: st, error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}
