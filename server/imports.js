/**
 * CSV chunk -> new Explee campaign, stopped right after it exists (Explee would
 * otherwise start sending on its own). The user, or Claude, starts it later.
 */
import { nowIso, tx } from './db.js';
import { assertImportable, providerOf } from './providers.js';
import { campaignKey, importKey, importOptions, isRefusal, launchBody, COLDRIG_PROJECT } from './coldrig.js';
import * as sh from './saleshandy.js';
import { LEAD_FIELDS } from './csv.js';

/** Waits, overridable in tests. */
export const timing = { pollMs: 3000, pollLimitMs: 15 * 60 * 1000 };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Reserves the chunk's emails and records the import. Throws when nothing is left to send. */
/** Leads by email across every CSV (newest file wins). */
export function leadsByEmail(db) {
  const map = new Map();
  for (const r of db.prepare('SELECT id, rows FROM csv_files ORDER BY id').all()) for (const l of JSON.parse(r.rows)) map.set(l.email, { ...l, csv_id: r.id });
  return map;
}

const norm = (v) => String(v ?? '').trim().toLowerCase();

/** Does a masked address (d****@gmail.com) fit this email? */
export function fitsMask(mask, email) {
  const m = norm(mask).match(/^(.)[^@]*\*[^@]*@(.+)$/);
  return m !== null && email.startsWith(m[1]) && email.endsWith(`@${m[2]}`);
}

/**
 * Every contact with the email of OUR lead it is. A contact that replied carries its real
 * address; one that did not carries only a mask, so it is matched by company name, then
 * the mask decides between same-name venues. Unmatched contacts keep email null.
 */
export function matchedContacts(db, ours = leadsByEmail(db)) {
  const byCompany = new Map();
  for (const l of ours.values()) {
    for (const n of new Set([norm(l.company_name), norm(l.last_name)])) if (n) byCompany.set(n, [...(byCompany.get(n) ?? []), l]);
  }
  return db.prepare('SELECT * FROM contacts').all().map((c) => {
    if (c.email && !c.email.includes('*')) return { ...c, our_email: norm(c.email) };
    let cands = byCompany.get(norm(c.company_name)) ?? byCompany.get(norm(String(c.name ?? '').replace(/^titolare\s+/i, ''))) ?? [];
    if (cands.length > 1 || c.email_masked) cands = cands.filter((l) => !c.email_masked || fitsMask(c.email_masked, l.email));
    return { ...c, our_email: cands.length === 1 ? cands[0].email : null };
  });
}

/**
 * Reserves the leads and records the import. Leads come from one CSV (csv_id + from/to or emails)
 * or, with only `emails`, from any CSV. Skips emails already imported, already contacted by any
 * account, or planned for another account. Throws when nothing is left to send.
 */
export function createImport(db, args) {
  const provider = assertImportable(db, args.account_id, 'Importi');
  const { slice, leads, options } = pickLeads(db, args, provider);
  return tx(db, () => {
    const { lastInsertRowid: id } = db.prepare(`INSERT INTO imports (csv_id,account_id,project_id,name,leads,options,status,created_at)
      VALUES (?,?,?,?,?,?,'queued',?)`).run(args.csv_id ?? null, args.account_id, projectOf(args, provider), String(args.name).slice(0, 80), JSON.stringify(leads), JSON.stringify(options), nowIso());
    const reserve = db.prepare('INSERT INTO assigned_emails (email, import_id) VALUES (?,?)');
    const unplan = db.prepare('DELETE FROM planned WHERE email=?');
    for (const l of leads) { reserve.run(l.email, id); unplan.run(l.email); }
    return { import_id: Number(id), leads: leads.length, already_assigned_or_contacted: slice.length - leads.length };
  });
}

const projectOf = (args, provider) => (provider === 'coldrig' ? COLDRIG_PROJECT : provider === 'saleshandy' ? sh.SALESHANDY_PROJECT : args.project_id);

/**
 * Zgjedh lead-et qe lejohen (pa shkruar asgje): i njejti filtër per cdo ofrues, ndaj nje email nuk shkon kurre
 * ne dy importe, as Explee + ColdRig. Hedh gabim kur nuk mbetet asnje.
 */
export function pickLeads(db, args, provider = 'explee') {
  let slice;
  if (args.csv_id) {
    const csv = db.prepare('SELECT * FROM csv_files WHERE id=?').get(args.csv_id);
    if (!csv) throw new Error(`CSV ${args.csv_id} nuk ekziston`);
    const all = JSON.parse(csv.rows);
    const wanted = Array.isArray(args.emails) ? new Set(args.emails.map((e) => String(e).toLowerCase())) : null;
    slice = all.slice(Math.max(0, Number(args.from ?? 0)), Math.min(all.length, Number(args.to ?? all.length))).filter((l) => wanted === null || wanted.has(l.email));
  } else {
    if (!Array.isArray(args.emails)) throw new Error('Jep csv_id ose emails');
    const map = leadsByEmail(db);
    slice = args.emails.map((e) => map.get(String(e).toLowerCase())).filter(Boolean);
  }
  const project = provider === 'coldrig' || provider === 'saleshandy' || db.prepare('SELECT id FROM projects WHERE account_id=? AND id=?').get(args.account_id, args.project_id);
  if (!project) throw new Error(`Projekti ${args.project_id} nuk eshte i llogarise ${args.account_id} (bej sync)`);
  const taken = db.prepare('SELECT 1 FROM assigned_emails WHERE email=?');
  // Explee dedupes inside one project only; this keeps a lido mailed from one account out of another.
  const contactedSet = new Set(matchedContacts(db).map((c) => c.our_email).filter(Boolean));
  const contacted = { get: (e) => contactedSet.has(e) };
  const plannedElsewhere = db.prepare('SELECT 1 FROM planned WHERE email=? AND account_id!=?');
  const held = db.prepare('SELECT 1 FROM held WHERE email=?');
  const leads = slice.filter((l) => !taken.get(l.email) && !contacted.get(l.email) && !plannedElsewhere.get(l.email, args.account_id) && !held.get(l.email));
  if (leads.length === 0) throw new Error('Te gjitha keto email-e jane caktuar, kontaktuar ose planifikuar per llogari tjeter');
  const options = provider === 'coldrig' ? importOptions(args) : provider === 'saleshandy' ? sh.importOptions(args)
    : { instructions: args.instructions, followup_instructions: args.followup_instructions, language: args.language };
  return { slice, leads, options };
}

/**
 * ColdRig preview_only: i njejti filtër, `previewOnly: true` te ColdRig, kthen mostrat. NUK cakton email dhe NUK regjistron import.
 * Pa Idempotency-Key (ColdRig nuk e regjistron preview-n).
 */
export async function previewImport(db, args, client) {
  if (assertImportable(db, args.account_id, 'Importi') === 'saleshandy') throw Object.assign(new Error('Saleshandy nuk ka preview/dry-run; sequence-i krijohet i pauzuar dhe e shikon ne Saleshandy para start'), { status: 400 });
  const { slice, leads, options } = pickLeads(db, args, 'coldrig');
  const preview = await client.post('/campaigns', launchBody(args.name, options, leads, { previewOnly: true }));
  return { preview: true, leads: leads.length, already_assigned_or_contacted: slice.length - leads.length, coldrig: preview, samples: preview?.samples ?? [] };
}

function setImport(db, id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE imports SET ${keys.map((k) => `${k}=?`).join(',')}, updated_at=? WHERE id=?`)
    .run(...keys.map((k) => (typeof fields[k] === 'object' && fields[k] !== null ? JSON.stringify(fields[k]) : fields[k])), nowIso(), id);
}

function payload(imp) {
  const opts = JSON.parse(imp.options ?? '{}');
  // Only Explee's fields leave: country, extra and person_id are ours.
  const leads = JSON.parse(imp.leads).map((l) => ({ ...Object.fromEntries(LEAD_FIELDS.map((f) => [f, l[f] ?? ''])), client_ref: l.client_ref || null }));
  const body = { project_id: imp.project_id, name: imp.name, leads };
  for (const k of ['instructions', 'followup_instructions', 'language']) if (opts[k]) body[k] = opts[k];
  return body;
}

/** No answer, 5xx, 429, or 409 key-in-use: the same request may still land, so it is retried, never given up. */
export const isTransient = (e) => e.status === undefined || e.status >= 500 || e.status === 429 || e.status === 409;

async function withRetry(fn, tries = 5) {
  for (let i = 1; ; i += 1) {
    try { return await fn(); } catch (e) {
      if (!isTransient(e) || i >= tries) throw e;
      await sleep(Math.min(timing.pollMs * 2 ** i, 60_000));
    }
  }
}

async function waitForTask(client, taskId) {
  const deadline = Date.now() + timing.pollLimitMs;
  for (;;) {
    const st = await withRetry(() => client.get(`/autogtm/campaigns/import/${taskId}`));
    if (st.status !== 'pending' && st.status !== 'running') return st;
    if (Date.now() > deadline) throw Object.assign(new Error(`Importi ${taskId} ende pa mbaruar pas 15 min, provohet perseri`), { status: 504 });
    await sleep(timing.pollMs);
  }
}

/** Outcome counts, and each imported lead's person_id kept on the lead (GDPR erasure matches on it). */
async function saveRows(db, imp, client, taskId) {
  const counts = {};
  const leads = JSON.parse(imp.leads);
  for (let offset = 0; ;) {
    const page = await withRetry(() => client.get(`/autogtm/campaigns/import/${taskId}/rows`, { offset, limit: 5000 }));
    for (const r of page.rows ?? []) {
      const k = r.outcome === 'skipped' ? `skipped:${r.reason}` : r.outcome;
      counts[k] = (counts[k] ?? 0) + 1;
      if (r.person_id && leads[r.index]) leads[r.index].person_id = r.person_id;
    }
    if (!page.has_more) break;
    offset = page.next_offset ?? offset + 5000;
  }
  setImport(db, imp.id, { leads });
  return counts;
}

const release = (db, id) => db.prepare('DELETE FROM assigned_emails WHERE import_id=?').run(id);

/**
 * Submits or resumes one import. Only a definite answer ends it: a 4xx on the submit
 * or a task that `failed` releases the emails. Anything uncertain keeps them reserved
 * and leaves a resumable status (`submitted`, `created_not_stopped`), retried on every sync tick.
 */
export async function runImport(db, importId, client) {
  const imp = db.prepare('SELECT * FROM imports WHERE id=?').get(importId);
  const vendor = providerOf(db, imp.account_id);
  if (vendor === 'coldrig') return runColdrigImport(db, imp, client);
  if (vendor === 'saleshandy') return runSaleshandyImport(db, imp, client);
  let taskId = imp.task_id;
  let campaignId = imp.campaign_id;
  try {
    if (!taskId) {
      const task = await withRetry(() => client.post('/autogtm/campaigns/import', payload(imp), { 'Idempotency-Key': `explee-panel-${imp.id}-${imp.created_at}` }));
      taskId = task.task_id;
      setImport(db, imp.id, { status: 'submitted', task_id: taskId, error: null });
    }
    if (!campaignId) {
      const st = await waitForTask(client, taskId);
      if (st.status === 'failed' || !st.result?.campaign_id) {
        release(db, imp.id);
        return setImport(db, imp.id, { status: st.status === 'failed' ? 'failed' : 'empty', result: st.result ?? null, error: st.error ? JSON.stringify(st.error) : null });
      }
      campaignId = st.result.campaign_id;
      setImport(db, imp.id, { campaign_id: campaignId, status: 'created_not_stopped', result: st.result });
    }
    await withRetry(() => client.post(`/autogtm/campaigns/${campaignId}/stop`));
    const rows = await saveRows(db, imp, client, taskId).catch((e) => ({ error: e.message }));
    const result = JSON.parse(db.prepare('SELECT result FROM imports WHERE id=?').get(imp.id).result ?? '{}');
    return setImport(db, imp.id, { status: 'stopped', result: { ...result, rows }, error: null });
  } catch (error) {
    if (!taskId && !isTransient(error)) {
      release(db, imp.id);
      return setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    }
    return setImport(db, imp.id, { status: taskId ? (campaignId ? 'created_not_stopped' : 'submitted') : 'queued', error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}

/**
 * ColdRig: POST /campaigns krijon DHE aktivizon, ndaj menjehere e pauzojme (si Explee: nis kur e nisim ne me start = resume).
 * task_id mban campaignId te ColdRig, campaign_id id e panelit. Vetem nje pergjigje e prere (4xx, edhe duplicate_campaign) i liron email-et;
 * cdo gje e pasigurt i mban te rezervuara dhe provohet perseri me te njejtin Idempotency-Key.
 */
async function runColdrigImport(db, imp, client) {
  let cid = imp.task_id;
  const transient = (e) => isTransient(e) && !isRefusal(e);
  const retry = async (fn) => { for (let i = 1; ; i += 1) { try { return await fn(); } catch (e) { if (!transient(e) || i >= 5) throw e; await sleep(Math.min(timing.pollMs * 2 ** i, 60_000)); } } };
  try {
    if (!cid) {
      const out = await retry(() => client.post('/campaigns', launchBody(imp.name, JSON.parse(imp.options ?? '{}'), JSON.parse(imp.leads)), { 'Idempotency-Key': importKey(imp) }));
      cid = out?.campaignId ? String(out.campaignId) : null;
      if (!cid) { release(db, imp.id); return setImport(db, imp.id, { status: 'empty', result: out ?? null, error: null }); }
      setImport(db, imp.id, { status: 'created_not_stopped', task_id: cid, campaign_id: campaignKey(cid), result: out, error: null });
    }
    await retry(() => client.post(`/campaigns/${encodeURIComponent(cid)}/pause`));
    return setImport(db, imp.id, { status: 'stopped', error: null });
  } catch (error) {
    if (!cid && !transient(error)) {
      release(db, imp.id);
      return setImport(db, imp.id, { status: 'failed', error: error.message.slice(0, 2000) });
    }
    return setImport(db, imp.id, { status: cid ? 'created_not_stopped' : 'queued', error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}

/**
 * Saleshandy: krijon sequence-n (aktiv por bosh), e pauzon MENJEHERE, vendos stop-on-reply (kodi 3 = "1"), shton hapat, krijon fushat e munguara,
 * importon lead-et ne hapin 1 dhe pret importin asinkron. Cdo faze ruhet te `result` (sequence te task_id), ndaj nje riprovim vazhdon aty ku mbeti
 * dhe nuk krijon hap/sequence te dyte. Gabim i prere (4xx) para importit te prospekteve i liron email-et; pas tij mbeten te rezervuara.
 */
async function runSaleshandyImport(db, imp, client) {
  const opts = JSON.parse(imp.options ?? '{}');
  const leads = JSON.parse(imp.leads);
  const st = { steps: [], ...JSON.parse(imp.result ?? 'null') };
  let sid = imp.task_id;
  const save = (fields = {}) => setImport(db, imp.id, { status: 'created_not_stopped', result: st, error: null, ...fields });
  const retry = async (fn) => { for (let i = 1; ; i += 1) { try { return await fn(); } catch (e) { if (!isTransient(e) || i >= 5) throw e; await sleep(Math.min(timing.pollMs * 2 ** i, 60_000)); } } };
  try {
    if (!sid) {
      sid = await retry(() => sh.createSequence(client, imp.name, opts));
      if (!sid) { release(db, imp.id); return setImport(db, imp.id, { status: 'empty', error: null }); }
      sid = String(sid);
      save({ task_id: sid, campaign_id: sh.campaignKey(sid) });
    }
    if (!st.paused) { await retry(() => sh.setStatus(client, sid, 'pause')); st.paused = true; save(); }
    if (!st.settings) { await retry(() => sh.applySettings(client, sid)); st.settings = true; save(); }
    while (st.steps.length < opts.sequence.length) {
      const stepId = await retry(() => sh.addStep(client, sid, opts.sequence[st.steps.length]));
      if (!stepId) throw Object.assign(new Error('Saleshandy nuk ktheu id per hapin e krijuar'), { status: 502 });
      st.steps.push(String(stepId)); save();
    }
    if (!st.request_id) {
      const rows = leads.map(sh.prospectRow);
      await retry(() => sh.ensureFields(client, rows));
      st.request_id = String(await retry(() => sh.importProspects(client, st.steps[0], leads, opts)));
      save();
    }
    if (!st.imported) {
      const deadline = Date.now() + timing.pollLimitMs;
      for (;;) {
        const r = await retry(() => sh.importStatus(client, st.request_id));
        if (r.done) { st.imported = true; st.report_url = r.report ?? null; break; }
        if (Date.now() > deadline) throw Object.assign(new Error(`Importi ${st.request_id} ende pa mbaruar pas 15 min, provohet perseri`), { status: 504 });
        await sleep(timing.pollMs);
      }
    }
    await retry(() => sh.setStatus(client, sid, 'pause')); // sigurim: sequence-i mbetet i pauzuar derisa ta nisim me start
    return setImport(db, imp.id, { status: 'stopped', result: st, error: null });
  } catch (error) {
    if (!isTransient(error) && !st.request_id) {
      release(db, imp.id);
      return setImport(db, imp.id, { status: 'failed', result: st, error: `${error.message}${sid ? ` (sequence ${sid} mbetet bosh e pauzuar te Saleshandy)` : ''}`.slice(0, 2000) });
    }
    return setImport(db, imp.id, { status: sid ? 'created_not_stopped' : 'queued', result: st, error: `Do provohet perseri: ${error.message}`.slice(0, 2000) });
  }
}

export const RESUMABLE = ['queued', 'submitted', 'created', 'created_not_stopped'];
