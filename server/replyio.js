/**
 * Reply.io (https://docs.reply.io, API v3, spec OpenAPI 3.1 "bundled.yaml"). Nje "account" = nje API key Reply.io.
 * Baza https://api.reply.io, rruga /v3/..., autentikimi Authorization: Bearer (v3; x-api-key ishte i v1/v2).
 * Reply.io hap bisedën: dergon email-in e pare dhe follow-up-et nga mailbox-et/domenet qe blen dhe mban vete,
 * e ndalon sekuencen e kontaktit sapo pergjigjet (settings.repliesHandlingType = markAsFinished). Biseden e marrim ne.
 *   sekuence ("sequence") -> campaigns (id i panelit = stableId(sequenceId), origjinali te raw.campaign_id),
 *   kontaktet e sekuences + fijet e inbox-it -> contacts (person_id = email), kategori/meeting intent pozitiv -> hot_leads.
 * Reply.io nuk ka projekte: nje projekt sintetik per llogari mban sekuencat.
 * Cdo fushe qe spec-u nuk e fikson (kategoria "Interested", sa email per kontakt) lexohet pa supozime te forta (SUPOZIM).
 */
import { createHash } from 'node:crypto';
import { tx } from './db.js';
import { mergeHotLeads } from './sync.js';
import { ACTIVE, clip, finishSync, first, later, listOf, lower, makeBearerClient, num, saveCampaign, saveProject, stableId } from './vendor.js';

export const REPLYIO_BASE = 'https://api.reply.io';
export const createClient = (key, opts) => makeBearerClient('Reply.io', REPLYIO_BASE, key, opts);

export const REPLYIO_PROJECT = stableId('replyio/account');
const MAX_PAGES = 50;
const PAGE = 100; // SUPOZIM: top deri 100 pranohet kudo (inbox lejon 1000, mesazhet 100)
/** SUPOZIM: kategoria e inbox-it me emer pozitiv (Interested, Meeting booked...); "Not interested", "Unqualified" dhe te ngjashmet nuk numerohen. */
const isPositive = (name) => /interest|positive|meeting|hot|qualified/i.test(String(name ?? '')) && !/\b(not|no|un|non)[\s_-]?(interest|qualified)|negative|uninterest|unqualified/i.test(String(name ?? ''));

/** GET /v3/whoami (cdo key e vlefshme) + planName nga GET /v3/billing (kerkon scope billing:read, mund te mungoje). */
export async function verify(client) {
  const w = await client.get('/v3/whoami');
  const b = await client.get('/v3/billing').catch(() => null);
  return { org_name: first(w?.orgName, w?.teamName, w?.username) ?? 'Reply.io', plan: first(b?.subscription?.planName, b?.subscription?.planState) };
}

async function paged(client, method, path, body, key) {
  const out = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = { top: PAGE, skip: page * PAGE };
    const data = method === 'GET' ? await client.get(path, query) : await client.request('POST', path, { query, body });
    const items = listOf(data, key);
    out.push(...items);
    if (data?.hasMore !== true || items.length === 0) break;
  }
  return out;
}

function allowedActions(status) {
  const s = String(status ?? '').toLowerCase();
  if (s === 'active') return ['stop'];
  if (s === 'paused' || s === 'new') return ['start'];
  return [];
}

const fullName = (a, b) => first([a, b].filter(Boolean).join(' '));

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = { projects: 1, campaigns: 0, contacts: 0, hot: 0 };
  try {
    const who = await client.get('/v3/whoami').catch((e) => { errors.push(`whoami: ${e.message}`); return null; });
    const bill = await client.get('/v3/billing').catch(() => null);
    if (who) db.prepare('UPDATE accounts SET billing=? WHERE id=?').run(JSON.stringify({ ...who, subscription: bill?.subscription ?? null }), account.id);
    const seqs = (await paged(client, 'GET', '/v3/sequences', undefined, 'items')).filter((s) => s.isArchived !== true);
    const idOf = new Map(seqs.map((s) => [String(s.id), stableId(`replyio/${s.id}`)]));
    // Fijet e inbox-it (bisedat me pergjigje) per te gjitha sekuencat, ne nje kerkese te faqezuar.
    const threads = seqs.length === 0 ? [] : await paged(client, 'POST', '/v3/inbox/threads/filter', { sequenceIds: seqs.map((s) => s.id), channels: ['email'] }, 'items')
      .catch((e) => { errors.push(`inbox: ${e.message}`); return []; });
    const threadOf = new Map();
    for (const t of threads) {
      const e = lower(t.contact?.email);
      if (e && t.sequence?.id !== undefined && t.sequence?.id !== null) threadOf.set(`${t.sequence.id}|${e}`, t);
    }
    const rows = [];
    const contacts = [];
    const hot = [];
    for (const s of seqs) {
      const sid = String(s.id);
      const id = idOf.get(sid);
      const st = s.status === 'new' ? null : await client.request('POST', `/v3/sequences/${encodeURIComponent(sid)}/stats`, { body: { filters: { dateRangePreset: 'allTime' } } })
        .catch((e) => { errors.push(`stats ${sid}: ${e.message}`); return null; });
      const ov = st?.emailOverview ?? {};
      rows.push({
        id, project_id: REPLYIO_PROJECT, name: first(s.name, sid), status: s.status, raw: { ...s, campaign_id: sid },
        // SUPOZIM: Reply.io numeron kontakte (contacted), jo email te derguara; e vendosim te emails_sent.
        analytics: { emails_sent: num(ov.contacted) ?? 0, total_replies: num(ov.replied) ?? 0, hot_leads: num(ov.interested) ?? 0, spend_usd: null, daily_budget_usd: null,
          leads_pool_used: num(ov.contacted), collected_leads_total: null, delivered: num(ov.delivered), bounced: num(ov.bounced), opted_out: num(ov.optedOut), meetings_booked: num(ov.meetingsBooked) },
        live_status: { label: s.status, detail: s.health && s.health !== 'healthy' ? `health: ${s.health}` : null, sending_now: ACTIVE.test(String(s.status ?? '')) && s.health !== 'blocked', allowed_actions: allowedActions(s.status) },
      });
      if (s.status === 'new') continue;
      try {
        for (const c of await paged(client, 'GET', `/v3/sequences/${encodeURIComponent(sid)}/contacts`, undefined, 'items')) {
          const email = lower(c.email);
          if (!email) continue;
          const t = threadOf.get(`${sid}|${email}`) ?? null;
          const replied = c.emailDisposition?.isReplied === true || t !== null;
          // SUPOZIM: API nuk jep numrim per kontakt; sent_count = 1 kur kontakti ka kaluar hapin e pare (ka pergjigje ose sekuenca e tij mbaroi), perndryshe 0.
          const sent = replied || ['finished', 'outOfOffice'].includes(c.statusInSequence) ? 1 : 0;
          const positive = t !== null && (t.hasMeetingIntent === true || isPositive(t.category?.name)) || c.meetingStatus === 'meetingBooked';
          const intent = t?.hasMeetingIntent ? 'meeting_intent' : first(t?.category?.name, c.meetingStatus === 'meetingBooked' ? 'meetingBooked' : null);
          const replyAt = replied ? first(t?.lastActivityDate) : null;
          const name = first(fullName(c.firstName, c.lastName), t?.contact?.fullName);
          contacts.push({ campaign: id, email, name, company: first(c.company, t?.contact?.companyName), subject: first(t?.subject), intent, sent, replies: replied ? 1 : 0, sentAt: null, replyAt,
            // SUPOZIM: pret pergjigjen tone nese ka pergjigje, nuk eshte bounce/opt-out dhe fija nuk eshte lexuar.
            needs: replied && c.emailDisposition?.isBounced !== true && c.isOptedOut !== true && t?.isRead !== true ? 1 : 0 });
          if (positive) {
            let text = clip(t?.bodyPreview);
            if (t?.id !== undefined) text = (await replyText(client, t.id).catch(() => null)) ?? text;
            const at = first(replyAt, c.addingDate) ?? new Date().toISOString();
            hot.push({ person_id: email, campaign_id: id, became_hot_at: at, replied_at: replyAt ?? at, name, email, company_name: first(c.company),
              // Pa sentiment nga API: "interested" = kategoria e inbox-it ose meeting intent; teksti i pergjigjes nga mesazhi i fundit hyres.
              why_hot: text ?? intent, raw: { contact: c, thread: t, reply_text: text } });
          }
        }
      } catch (e) {
        errors.push(`contacts ${sid}: ${e.message}`);
      }
    }
    tx(db, () => {
      saveProject(db, account.id, REPLYIO_PROJECT, 'reply.io', { id: REPLYIO_PROJECT, domain: 'reply.io', note: 'Reply.io nuk ka projekte; projekt sintetik per sekuencat' });
      for (const r of rows) saveCampaign(db, account.id, r);
      const up = db.prepare(`INSERT INTO contacts (account_id,campaign_id,person_id,email,name,company_name,latest_subject,latest_intent,sent_count,reply_count,latest_sent_at,latest_reply_at,needs_reply,lead_status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET email=excluded.email, name=COALESCE(excluded.name,name), company_name=COALESCE(excluded.company_name,company_name),
        latest_subject=COALESCE(excluded.latest_subject,latest_subject), latest_intent=excluded.latest_intent, sent_count=excluded.sent_count, reply_count=excluded.reply_count,
        latest_sent_at=COALESCE(excluded.latest_sent_at,latest_sent_at), latest_reply_at=excluded.latest_reply_at, needs_reply=excluded.needs_reply, lead_status=excluded.lead_status`);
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

/** Teksti i pergjigjes: mesazhi i fundit hyres (isOutbound=false) i fijes; mesazhet vijne nga me i vjetri, 100 per faqe. */
async function replyText(client, threadId) {
  const ms = await paged(client, 'GET', `/v3/inbox/threads/${encodeURIComponent(threadId)}/messages`, undefined, 'items');
  const m = ms.filter((x) => x.isOutbound === false).at(-1) ?? ms.at(-1);
  return clip(m?.body?.replace(/<[^>]+>/g, ' '), 600);
}

/** start = start (ose rifillim i nje sekuence te pauzuar), stop = pause. Arkivimi nuk ekspozohet nga paneli. */
export function campaignAction(client, raw, action) {
  const id = encodeURIComponent(raw.campaign_id);
  if (action === 'start') return client.post(`/v3/sequences/${id}/start`);
  if (action === 'stop') return client.post(`/v3/sequences/${id}/pause`);
  throw Object.assign(new Error(`Reply.io nuk mbeshtet "${action}" (vetem start dhe stop = pause)`), { status: 400 });
}

/** Fija e inbox-it per kontaktin (email) ne kete sekuence: filter me search, pastaj perputhje e saktë e email-it. */
async function findThread(client, raw, personId) {
  const email = String(personId).toLowerCase();
  const ts = await paged(client, 'POST', '/v3/inbox/threads/filter', { sequenceIds: [Number(raw.campaign_id)], search: email }, 'items');
  const t = ts.find((x) => lower(x.contact?.email) === email);
  if (!t) throw Object.assign(new Error(`Reply.io: nuk ka fije ne inbox per ${email} ne kete sekuence`), { status: 404 });
  return t;
}

export async function getThread(client, raw, personId) {
  const t = await findThread(client, raw, personId);
  const messages = await paged(client, 'GET', `/v3/inbox/threads/${encodeURIComponent(t.id)}/messages`, undefined, 'items');
  return { person_id: String(personId).toLowerCase(), thread_id: t.id, subject: t.subject, category: t.category?.name ?? null, messages };
}

/**
 * Pergjigjja dergohet nga mailbox-i i Reply.io i sekuences (kushton API credits ne planet me kredite). Zakonisht pergjigjemi nga
 * mailbox-i yne; kjo eshte vetem per rastin kur e kerkon ai qe e therret. Idempotency-Key nga fija + teksti.
 */
export async function reply(client, raw, personId, bodyText) {
  const t = await findThread(client, raw, personId);
  const key = createHash('sha256').update(`${t.id}|${bodyText}`).digest('hex').slice(0, 64);
  return client.post(`/v3/inbox/threads/${encodeURIComponent(t.id)}/messages`, { channel: 'email', message: String(bodyText), to: { email: String(personId).toLowerCase() } }, { 'Idempotency-Key': key });
}

// ---- Import (sekuence e re nga lead-et tona, e pa nisur) ----

/**
 * Pranon `sequence` si [{subject?, body, delay_days}] (edhe delayDays), 1-10 hapa, hapi 1 me subject pa "Re:", delay_days 0-60;
 * OSE `existing_sequence_id` (sekuence ekzistuese: shtohen vetem kontaktet). Opsionale: email_account_ids (mailbox-et e Reply.io), schedule_id.
 * Variablat: {{firstName}} {{last_name}} {{company}} {{job_title}} {{country}} dhe {{kolona_e_CSV}} (fushe e personalizuar e Reply.io).
 */
export function importOptions(args, leads = []) {
  const options = parseOptions(args);
  if (leads.length > 0) assertVariables(options, leads); // para se te rezervohen email-et
  return options;
}

function parseOptions(args) {
  const bad = (m) => Object.assign(new Error(`Reply.io: ${m}`), { status: 400 });
  const ids = (v, what) => {
    if (v === undefined || v === null) return undefined;
    if (!Array.isArray(v) || v.some((x) => !Number.isInteger(Number(x)) || Number(x) < 1)) throw bad(`${what} kerkohet si liste numrash te plote`);
    return v.map(Number);
  };
  const out = { emailAccountIds: ids(args.email_account_ids, 'email_account_ids'), scheduleId: args.schedule_id === undefined || args.schedule_id === null ? undefined : Number(args.schedule_id) };
  if (out.scheduleId !== undefined && (!Number.isInteger(out.scheduleId) || out.scheduleId < 1)) throw bad('schedule_id kerkohet (numer i plote)');
  if (args.existing_sequence_id !== undefined && args.existing_sequence_id !== null && args.existing_sequence_id !== '') {
    const sid = Number(args.existing_sequence_id);
    if (!Number.isInteger(sid) || sid < 1) throw bad('existing_sequence_id kerkohet (numer i plote)');
    return { ...out, existingSequenceId: sid };
  }
  const seq = args.sequence;
  if (!Array.isArray(seq) || seq.length < 1 || seq.length > 10) throw bad('sequence kerkohet (1-10 hapa) ose existing_sequence_id');
  const sequence = seq.map((s, i) => {
    const subject = s.subject === undefined || s.subject === null || s.subject === '' ? undefined : String(s.subject);
    const body = String(s.body ?? '');
    const delayDays = Number(s.delay_days ?? s.delayDays ?? (i === 0 ? 0 : NaN));
    const e = (m) => bad(`hapi ${i + 1}: ${m}`);
    if (body === '' || body.length > 20000) throw e('body kerkohet (1-20000 shkronja)');
    if (!Number.isInteger(delayDays) || delayDays < 0 || delayDays > 60) throw e('delay_days kerkohet (numer i plote 0-60)');
    if (i === 0 && (subject === undefined || /^re:/i.test(subject.trim()))) throw e('subject kerkohet dhe nuk fillon me "Re:"');
    if (subject !== undefined && (subject.length > 300 || /[\r\n\t]/.test(subject))) throw e('subject: nje rresht, deri 300 shkronja');
    return { subject, body, delayDays };
  });
  return { ...out, sequence };
}

/** Emrat e variablave te Reply.io (SUPOZIM: FirstName ne spec; te tjerat sipas GET /v3/email-templates/variables kur ekziston, perndryshe kandidati i pare). */
const STD = {
  firstname: ['FirstName'], first_name: ['FirstName'], lastname: ['LastName'], last_name: ['LastName'],
  company: ['Company', 'CompanyName'], company_name: ['Company', 'CompanyName'], companyname: ['Company', 'CompanyName'],
  job_title: ['Title', 'JobTitle'], jobtitle: ['Title', 'JobTitle'], title: ['Title', 'JobTitle'],
  country: ['Country'], city: ['City'],
};
const TOKEN = /\{\{\s*([\w.-]+)\s*\}\}/g;

/** Tokenet e perdorura ne hapat, pa perseritje. */
export function tokensOf(sequence) {
  const set = new Set();
  for (const s of sequence ?? []) for (const t of `${s.subject ?? ''}\n${s.body}`.matchAll(TOKEN)) set.add(t[1]);
  return [...set];
}

/** Token yni -> variabla e Reply.io; `known` = bashkesia e celesave nga /v3/email-templates/variables (e zbrazet nese s'u lexua). */
export function mapToken(token, known = new Set()) {
  const std = STD[token.toLowerCase()];
  if (std) return { std: true, key: std.find((k) => known.has(k)) ?? std[0] };
  return { std: false, key: token };
}

/** Nderton tekstin me variablat e Reply.io. Trupi pa HTML: rreshtat e rinj behen <br> (SUPOZIM: Reply.io e pret mesazhin si HTML). */
export function renderCopy(text, known, { html = false } = {}) {
  const t = String(text).replace(TOKEN, (_, tok) => `{{${mapToken(tok, known).key}}}`);
  return html && !/<\/?[a-z][^>]*>/i.test(t) ? t.replace(/\r?\n/g, '<br>') : t;
}

/** Vlera e lead-it per nje token (fushat e njohura ose kolona ekstra e CSV-se). */
export function tokenValue(lead, token) {
  const k = token.toLowerCase();
  const map = { firstname: 'first_name', lastname: 'last_name', company: 'company_name', companyname: 'company_name', jobtitle: 'job_title', title: 'job_title' };
  const field = map[k] ?? token;
  return String(lead[field] ?? lead.extra?.[token] ?? lead.extra?.[field] ?? '').trim();
}

/** Para se te rezervohen email-et: cdo variabel e perdorur duhet te kete vlere te cdo lead-i (perveç firstName qe ka zevendesim). */
export function assertVariables(options, leads) {
  for (const tok of tokensOf(options.sequence)) {
    if (STD[tok.toLowerCase()]?.[0] === 'FirstName') continue;
    const miss = leads.filter((l) => tokenValue(l, tok) === '');
    if (miss.length > 0) throw Object.assign(new Error(`Reply.io: variabla {{${tok}}} nuk ka vlere te ${miss.length} lead-e (p.sh. ${miss[0].email}); shto kolonen ose hiqe nga teksti`), { status: 400 });
  }
}

/** Trupi i POST /v3/sequences: hapat tane, pa u nisur (sekuenca krijohet me status "new"), stop-on-reply eksplicit. */
export function sequenceBody(name, options, known) {
  const body = {
    name: String(name).slice(0, 200),
    // repliesHandlingType markAsFinished = kush pergjigjet del nga sekuenca (parazgjedhja e Reply.io, e vendosur ketu qarte); List-Unsubscribe aktiv.
    settings: { repliesHandlingType: 'markAsFinished', isListUnsubscribeHeaderEnabled: true },
    steps: options.sequence.map((s) => ({
      type: 'email', executionMode: 'automatic', delayInMinutes: s.delayDays * 1440,
      variants: [{ ...(s.subject === undefined ? {} : { subject: renderCopy(s.subject, known) }), message: renderCopy(s.body, known, { html: true }) }],
    })),
  };
  if (options.emailAccountIds) body.emailAccounts = options.emailAccountIds;
  if (options.scheduleId !== undefined) body.scheduleId = options.scheduleId;
  return body;
}

const urlOf = (v) => { const s = String(v ?? '').trim(); return /^https?:\/\//i.test(s) ? s : undefined; };

/** Lead-i yne -> element i POST /v3/contacts/import. firstName eshte e detyrueshme: zevendesohet me kompanine ose pjesen para @. */
export function contactItem(l, customTokens = []) {
  const item = { email: l.email, firstName: first(String(l.first_name ?? '').trim(), String(l.company_name ?? '').trim(), l.email.split('@')[0]) };
  for (const [k, v] of Object.entries({ lastName: l.last_name, title: l.job_title, company: l.company_name, country: l.country, city: tokenValue(l, 'city') })) { const s = String(v ?? '').trim(); if (s !== '') item[k] = s; }
  const li = urlOf(l.linkedin_url);
  if (li) item.linkedInUrl = li;
  const cf = customTokens.map((t) => ({ name: t, value: tokenValue(l, t) })).filter((x) => x.value !== '');
  if (cf.length > 0) item.customFields = cf;
  return item;
}

/** Celesat e variablave qe Reply.io i njeh (GET /v3/email-templates/variables: prospect/team/advanced -> grupe -> [{key}]). */
export async function knownVariables(client) {
  const v = await client.get('/v3/email-templates/variables').catch(() => null);
  const keys = new Set();
  const walk = (o) => { if (Array.isArray(o)) o.forEach((x) => { if (typeof x?.key === 'string') keys.add(x.key); else walk(x); }); else if (o && typeof o === 'object') Object.values(o).forEach(walk); };
  walk(v);
  return keys;
}

/** Krijon (nese mungojne) fushat e personalizuara per variablat jo standarde; kthen emrat. */
export async function ensureCustomFields(client, tokens) {
  const custom = tokens.filter((t) => !mapToken(t).std);
  if (custom.length === 0) return [];
  const have = new Set(listOf(await client.get('/v3/custom-fields'), 'items').map((f) => String(f.title).toLowerCase()));
  for (const t of custom) if (!have.has(t.toLowerCase())) await client.post('/v3/custom-fields', { title: t, fieldType: 'text' });
  return custom;
}

export const importKey = (imp) => `lead-marketing-import-${imp.id}-${imp.created_at}`;
export const campaignKey = (sid) => stableId(`replyio/${sid}`);

/** Sekuenca ekzistuese: nuk duhet te jete aktive (kontaktet do niseshin menjehere) dhe stop-on-reply vendoset eksplicit. */
export async function prepareExisting(client, sid) {
  const s = await client.get(`/v3/sequences/${encodeURIComponent(sid)}`);
  if (s?.status === 'active') throw Object.assign(new Error(`Reply.io: sekuenca ${sid} eshte aktive; pauzoje para se te shtosh kontakte`), { status: 400 });
  if (s?.settings && s.settings.repliesHandlingType !== 'markAsFinished') {
    await client.request('PATCH', `/v3/sequences/${encodeURIComponent(sid)}`, { body: { settings: { ...s.settings, repliesHandlingType: 'markAsFinished' } } });
  }
  return s;
}

/** Shton kontaktet dhe i regjistron ne sekuence: POST /v3/contacts/import me options.sequenceId; ne grupe nga 500. Kthen totalet. */
export async function addContacts(client, sid, leads, customTokens) {
  const total = { added: 0, updated: 0, skipped: 0, failed: 0, enrolled: 0, notEnrolled: 0, errors: [] };
  for (let i = 0; i < leads.length; i += 500) {
    const items = leads.slice(i, i + 500).map((l) => contactItem(l, customTokens));
    // Kurre nuk rikontaktojme kontakte te fshire (cregjistrim, kerkese fshirjeje) as kontakte ekzistues te Reply.io (mund te jene opt-out atje): preken vetem te rinjte.
    const out = await client.post('/v3/contacts/import', { items, options: { sequenceId: Number(sid), overwriteExisting: false, skipExisting: true, restoreDeleted: false } });
    for (const k of ['added', 'updated', 'skipped', 'failed']) total[k] += num(out?.[k]) ?? 0;
    total.enrolled += num(out?.enrollment?.enrolled) ?? 0;
    total.notEnrolled += num(out?.enrollment?.notEnrolled) ?? 0;
    if (out?.enrollment?.error) total.errors.push(out.enrollment.error);
    listOf(out, 'items').forEach((it, n) => { if (it.status === 'failed' && total.errors.length < 10) total.errors.push(`${items[n]?.email}: ${it.error}`); });
  }
  return total;
}

/* ---- Grepa e importit (shiko providers.js / imports.js): ofruesi e mban vete kodin e tij ---- */
const int = { type: 'integer' };
const str = { type: 'string' };

export const PROJECT = REPLYIO_PROJECT;
export const API_BASE = REPLYIO_BASE;
export const API_PATH = '/v3/whoami';
export const IMPORT_DOC = 'Reply.io: sequence si me ColdRig (offer nuk duhet; variablat {{firstName}}, {{company}}, {{last_name}}, {{job_title}}, {{country}} dhe {{kolona_e_CSV}} kalojne te variablat e Reply.io, kolonat e tjera krijohen si fusha te personalizuara), ose existing_sequence_id (sekuence ekzistuese jo aktive, shtohen vetem kontaktet); email_account_ids/schedule_id opsionale. Sekuenca krijohet e PA nisur, stop-on-reply eksplicit (markAsFinished); nise me campaign_action start. preview_only nuk ekziston per Reply.io.';
export const IMPORT_INPUT = {
  sequence: { type: 'array', description: 'Hapat e email-it', items: { type: 'object', properties: { subject: str, body: str, delay_days: int }, required: ['body'] } },
  existing_sequence_id: { ...int, description: 'Vetem Reply.io: id e nje sekuence ekzistuese (jo aktive) ne vend te sequence' },
  email_account_ids: { type: 'array', items: int, description: 'ID e mailbox-eve te ofruesit per fushaten e re' },
  schedule_id: { ...int, description: 'Vetem Reply.io: orari (schedule) i sekuences' },
};

/**
 * Reply.io: krijon sekuencen me tekstin tone (POST /v3/sequences, stop-on-reply eksplicit te sequenceBody, e PA nisur: statusi "new"), pastaj shton kontaktet
 * (POST /v3/contacts/import me options.sequenceId). Nuk nis asgje: e nis nje njeri me campaign_action start. task_id mban id e sekuences.
 * Rifillimi eshte i sigurt: sekuenca krijohet me Idempotency-Key, kontaktet qe ekzistojne nuk mbishkruhen, nuk rifuten dhe nuk rikthehen nese jane fshire (skipped raportohet te result).
 */
export async function runImport(db, imp, client, h) {
  const opts = JSON.parse(imp.options ?? '{}');
  let sid = imp.task_id;
  try {
    if (!sid) {
      if (opts.existingSequenceId) {
        await prepareExisting(client, opts.existingSequenceId);
        sid = String(opts.existingSequenceId);
      } else {
        const known = await knownVariables(client);
        const out = await h.withRetry(() => client.post('/v3/sequences', sequenceBody(imp.name, opts, known), { 'Idempotency-Key': importKey(imp) }));
        if (out?.id === undefined || out?.id === null) { h.release(db, imp.id); return h.setImport(db, imp.id, { status: 'empty', result: out ?? null, error: null }); }
        sid = String(out.id);
      }
      h.setImport(db, imp.id, { status: 'created_not_stopped', task_id: sid, campaign_id: campaignKey(sid), result: { sequence_id: sid }, error: null });
    }
    const tokens = await ensureCustomFields(client, tokensOf(opts.sequence));
    const totals = await h.withRetry(() => addContacts(client, sid, JSON.parse(imp.leads), tokens));
    if (totals.added + totals.updated + totals.skipped === 0) {
      h.release(db, imp.id);
      return h.setImport(db, imp.id, { status: 'empty', result: { sequence_id: sid, ...totals }, error: totals.errors.join(' | ').slice(0, 2000) || null });
    }
    return h.setImport(db, imp.id, { status: 'stopped', result: { sequence_id: sid, ...totals }, error: null });
  } catch (error) {
    if (!h.isTransient(error)) {
      h.release(db, imp.id);
      return h.setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    }
    return h.setImport(db, imp.id, { status: sid ? 'created_not_stopped' : 'queued', error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}
