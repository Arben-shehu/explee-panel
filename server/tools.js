/**
 * Every action of the panel, once. The React UI calls them at POST /api/tools/:name
 * and Claude calls the same ones over MCP, so both always see and do the same.
 * API keys never leave this file in a response: accounts show only the last 4 chars.
 */
import { nowIso } from './db.js';
import { splitRanges, toCsv, toLeads } from './csv.js';
import { createImport, leadsByEmail, matchedContacts, previewImport } from './imports.js';
import { ASSIGN_TOOLS, leadStates, stateLookup } from './assign.js';
import { DETAIL_TOOLS } from './details.js';
import { GROUP_TOOLS } from './groups.js';
import { STATUS_TOOLS, effectiveStatus, leadKey, statusMap } from './status.js';
import { PROVIDERS, assertExplee, assertImportable, checkProvider, otherProvider, providerOf } from './providers.js';
import { campaignRaw } from './vendor.js';

const J = (v) => (v ? JSON.parse(v) : null);
const int = { type: 'integer' };
const str = { type: 'string' };
const acc = { account_id: { ...int, description: 'ID e llogarise ne panel (list_accounts)' } };
const camp = { ...acc, campaign_id: int };

function accountRow(r) {
  return { id: r.id, name: r.name, provider: r.provider ?? 'explee', org_name: r.org_name, key: `…${r.key_last4}`, created_at: r.created_at, last_sync_at: r.last_sync_at, last_sync_error: r.last_sync_error };
}

/** Verifikon nje key te ofruesi dhe kthen {org_name, plan}. Rruga e Explee mbetet /me. */
async function verifyKey(ctx, provider, key) {
  const other = otherProvider(provider);
  if (other) return other.verify(ctx.clientForKey(key, provider));
  const me = await ctx.clientForKey(key).get('/me');
  return { org_name: me.organization?.name ?? null, plan: me.plan };
}

/** Rreshti i fushates te vendorit te jo-Explee (raw ka ID-te origjinale). */
const vendorCampaign = (ctx, accountId, campaignId) => ({ other: otherProvider(providerOf(ctx.db, accountId)), raw: campaignRaw(ctx.db, accountId, campaignId) });

function campaignRow(r) {
  const a = J(r.analytics) ?? {};
  const s = J(r.live_status) ?? {};
  return {
    account_id: r.account_id, account: r.account_name, project_id: r.project_id, id: r.id, name: r.name, status: r.status,
    label: s.label, detail: s.detail, sending_now: s.sending_now, emails_sent: a.emails_sent, replies: a.total_replies, hot_leads: a.hot_leads,
    spend_usd: a.spend_usd, daily_budget_usd: a.daily_budget_usd, pool_used: a.leads_pool_used, pool_pending: a.leads_pool_pending,
    collected: a.collected_leads_total, today: s.today, allowed_actions: s.allowed_actions, updated_at: r.updated_at,
  };
}

function where(args, map) {
  const parts = [];
  const vals = [];
  for (const [arg, col] of Object.entries(map)) {
    if (args[arg] !== undefined && args[arg] !== null && args[arg] !== '') { parts.push(`${col}=?`); vals.push(args[arg]); }
  }
  return { sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '', vals };
}

function counts(values) {
  const out = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

export const TOOLS = {
  list_accounts: {
    description: 'Llogarite e panelit (Explee, Krabat, distribute.you, ColdRig, Saleshandy), pa API key.',
    input: {},
    run: ({ db }) => db.prepare('SELECT * FROM accounts ORDER BY id').all().map(accountRow),
  },
  add_account: {
    description: 'Shton nje llogari (provider: explee | krabat | distribute | coldrig | saleshandy, parazgjedhja explee). Verifikon key-n te ofruesi dhe ben sync menjehere.',
    input: { name: str, api_key: str, provider: { type: 'string', enum: PROVIDERS } }, required: ['name', 'api_key'],
    run: async (ctx, { name, api_key, provider }) => {
      const key = String(api_key).trim();
      const prov = checkProvider(provider);
      const who = await verifyKey(ctx, prov, key);
      const { lastInsertRowid } = ctx.db.prepare('INSERT INTO accounts (name,key_enc,key_last4,org_name,created_at,provider) VALUES (?,?,?,?,?,?)')
        .run(String(name).trim(), ctx.crypto.encrypt(key), key.slice(-4), who.org_name, nowIso(), prov);
      const sync = await ctx.syncOne(Number(lastInsertRowid));
      return { id: Number(lastInsertRowid), provider: prov, org: who.org_name, plan: who.plan, sync };
    },
  },
  update_account: {
    description: 'Ndryshon emrin ose API key-n e nje llogarie.',
    input: { ...acc, name: str, api_key: str }, required: ['account_id'],
    run: async (ctx, { account_id, name, api_key }) => {
      if (name) ctx.db.prepare('UPDATE accounts SET name=? WHERE id=?').run(String(name).trim(), account_id);
      if (api_key) {
        const key = String(api_key).trim();
        await verifyKey(ctx, providerOf(ctx.db, account_id), key);
        ctx.db.prepare('UPDATE accounts SET key_enc=?, key_last4=? WHERE id=?').run(ctx.crypto.encrypt(key), key.slice(-4), account_id);
      }
      return accountRow(ctx.db.prepare('SELECT * FROM accounts WHERE id=?').get(account_id));
    },
  },
  remove_account: {
    description: 'Heq llogarine dhe te dhenat e saj lokale (nuk prek asgje te Explee).',
    input: acc, required: ['account_id'],
    run: ({ db }, { account_id }) => {
      for (const t of ['projects', 'campaigns', 'contacts', 'hot_leads']) db.prepare(`DELETE FROM ${t} WHERE account_id=?`).run(account_id);
      db.prepare('DELETE FROM accounts WHERE id=?').run(account_id);
      return { removed: account_id };
    },
  },
  sync: {
    description: 'Sinkronizon tani nje llogari (account_id) ose te gjitha.',
    input: acc,
    run: (ctx, { account_id }) => (account_id ? ctx.syncOne(account_id) : ctx.syncAll()),
  },
  list_projects: {
    description: 'Projektet e Explee per cdo llogari.',
    input: acc,
    run: ({ db }, args) => {
      const w = where(args, { account_id: 'p.account_id' });
      return db.prepare(`SELECT p.*, a.name AS account_name FROM projects p JOIN accounts a ON a.id=p.account_id ${w.sql} ORDER BY p.account_id, p.id`).all(...w.vals)
        .map((r) => ({ account_id: r.account_id, account: r.account_name, ...J(r.raw) }));
    },
  },
  list_campaigns: {
    description: 'Fushatat me statistikat e fundit (dërguar, pergjigje, hot, pool, shpenzim).',
    input: { ...acc, project_id: int, include_archived: { type: 'boolean' } },
    run: ({ db }, args) => {
      const w = where(args, { account_id: 'c.account_id', project_id: 'c.project_id' });
      const arch = args.include_archived ? '' : `${w.sql ? ' AND' : 'WHERE'} c.status != 'archived'`;
      return db.prepare(`SELECT c.*, a.name AS account_name FROM campaigns c JOIN accounts a ON a.id=c.account_id ${w.sql}${arch} ORDER BY c.account_id, c.id DESC`)
        .all(...w.vals).map(campaignRow);
    },
  },
  campaign_action: {
    description: 'start | stop | archive | unarchive per nje fushate (archive/unarchive vetem Explee). Krabat: start kerkon daily_budget_usd dhe vepron mbi workspace-in; stop = pause. ColdRig, Saleshandy: start = resume, stop = pause, pa archive.',
    input: { ...camp, action: { type: 'string', enum: ['start', 'stop', 'archive', 'unarchive'] }, daily_budget_usd: { type: 'number', description: 'Vetem Krabat start: buxheti ditor ne USD' } },
    required: ['account_id', 'campaign_id', 'action'],
    run: async (ctx, { account_id, campaign_id, action, daily_budget_usd }) => {
      const { other, raw } = providerOf(ctx.db, account_id) !== 'explee' ? vendorCampaign(ctx, account_id, campaign_id) : { other: null };
      const out = other ? await other.campaignAction(ctx.client(account_id), raw, action, { daily_budget_usd })
        : await ctx.client(account_id).post(`/autogtm/campaigns/${campaign_id}/${action}`);
      await ctx.syncOne(account_id);
      return out;
    },
  },
  update_campaign_copy: {
    description: 'Ndryshon brief-in e email-it (instructions, followup_instructions, language). Pa link: Explee i refuzon.',
    input: { ...camp, instructions: str, followup_instructions: str, language: str }, required: ['account_id', 'campaign_id'],
    run: (ctx, { account_id, campaign_id, ...body }) => assertExplee(ctx.db, account_id, 'update_campaign_copy') ?? ctx.client(account_id).request('PATCH', `/autogtm/campaigns/${campaign_id}`, { body }),
  },
  list_conversations: {
    description: 'Kujt i eshte derguar email dhe kush u pergjigj. filter: replied | need_reply | all.',
    input: { ...camp, filter: { type: 'string', enum: ['all', 'replied', 'need_reply'] }, search: str, crm_status: str, limit: int },
    run: ({ db }, args) => {
      const w = where(args, { account_id: 'c.account_id', campaign_id: 'c.campaign_id' });
      const extra = [];
      const vals = [...w.vals];
      if (args.filter === 'replied') extra.push('c.reply_count > 0');
      if (args.filter === 'need_reply') extra.push('c.needs_reply = 1');
      if (args.search) { extra.push('(c.email LIKE ? OR c.name LIKE ? OR c.company_name LIKE ?)'); vals.push(...Array(3).fill(`%${args.search}%`)); }
      const sql = [w.sql, ...extra.map((e, i) => (i === 0 && !w.sql ? `WHERE ${e}` : `AND ${e}`))].join(' ');
      const ours = leadsByEmail(db);
      const match = new Map(matchedContacts(db, ours).map((c) => [`${c.account_id}/${c.campaign_id}/${c.person_id}`, c.our_email]));
      const statuses = statusMap(db);
      // Name: Explee's contact, else Explee's company, else our own lead (the lido name from the CSV).
      // Email: the real one once they reply; before that Explee only shows a mask, so we show our CSV's.
      return db.prepare(`SELECT c.*, a.name AS account FROM contacts c JOIN accounts a ON a.id=c.account_id ${sql}
        ORDER BY COALESCE(c.latest_reply_at, c.latest_sent_at) DESC LIMIT ?`).all(...vals, Math.min(Number(args.limit) || 500, 5000)).map((c) => {
        const ourEmail = match.get(`${c.account_id}/${c.campaign_id}/${c.person_id}`);
        const o = ourEmail ? ours.get(ourEmail) : null;
        const st = statuses.get(leadKey(ourEmail, c.person_id)) ?? statuses.get(leadKey(null, c.person_id));
        return { ...c, email: c.email || ourEmail || c.email_masked, our_email: ourEmail ?? null, name: c.name || c.company_name || o?.company_name || '',
          crm_status: effectiveStatus(st, c.lead_status), note: st?.note ?? null, ours: o ? { country: o.country, ...o.extra } : null };
      }).filter((c) => !args.crm_status || (args.crm_status === 'none' ? !c.crm_status : c.crm_status === args.crm_status));
    },
  },
  get_thread: {
    description: 'E gjithe biseda me nje kontakt (email-et tona + pergjigjet), live nga ofruesi. Per Krabat/distribute/ColdRig/Saleshandy person_id = email-i i kontaktit.',
    input: { ...camp, person_id: str }, required: ['account_id', 'campaign_id', 'person_id'],
    run: (ctx, { account_id, campaign_id, person_id }) => {
      if (providerOf(ctx.db, account_id) === 'explee') return ctx.client(account_id).get(`/autogtm/campaigns/${campaign_id}/inbox/${encodeURIComponent(person_id)}`);
      const { other, raw } = vendorCampaign(ctx, account_id, campaign_id);
      return other.getThread(ctx.client(account_id), raw, person_id);
    },
  },
  translate_message: {
    description: 'Perkthen ne anglisht nje email te bisedes (tonin ose pergjigjen e lead-it). message_id nga get_thread. Falas, ruhet 30 dite te Explee.',
    input: { ...camp, person_id: str, message_id: str }, required: ['account_id', 'campaign_id', 'person_id', 'message_id'],
    run: (ctx, { account_id, campaign_id, person_id, message_id }) => assertExplee(ctx.db, account_id, 'translate_message') ?? ctx.client(account_id)
      .get(`/autogtm/campaigns/${campaign_id}/inbox/${encodeURIComponent(person_id)}/messages/${encodeURIComponent(message_id)}/translation`),
  },
  reply: {
    description: 'I pergjigjet nje kontakti qe ka shkruar (vetem tekst).',
    input: { ...camp, person_id: str, body_text: str }, required: ['account_id', 'campaign_id', 'person_id', 'body_text'],
    run: async (ctx, { account_id, campaign_id, person_id, body_text }) => {
      let out;
      if (providerOf(ctx.db, account_id) === 'explee') out = await ctx.client(account_id).post(`/autogtm/campaigns/${campaign_id}/inbox/${encodeURIComponent(person_id)}/reply`, { body_text });
      else {
        const { other, raw } = vendorCampaign(ctx, account_id, campaign_id);
        out = await other.reply(ctx.client(account_id), raw, person_id, body_text);
      }
      await ctx.syncOne(account_id);
      return out;
    },
  },
  list_hot_leads: {
    description: 'Hot leads (pergjigje me interes) te te gjitha llogarive.',
    input: acc,
    run: ({ db }, args) => {
      const w = where(args, { account_id: 'h.account_id' });
      return db.prepare(`SELECT h.account_id, a.name AS account, h.person_id, h.campaign_id, h.became_hot_at, h.replied_at, h.name, h.email, h.job_title,
        h.company_name, h.company_domain, h.phone, h.why_hot, h.note FROM hot_leads h JOIN accounts a ON a.id=h.account_id ${w.sql} ORDER BY h.became_hot_at DESC`).all(...w.vals);
    },
  },
  upload_csv: {
    description: 'Ngarkon nje CSV me lead-e (kolonat BYOL: email, first_name, last_name, company_domain, job_title, ...). defaults mbush fushat bosh, p.sh. {"first_name":"Titolare","job_title":"Titolare"}.',
    input: { name: str, content: str, defaults: { type: 'object', properties: { first_name: str, last_name: str, job_title: str } } }, required: ['name', 'content'],
    run: ({ db }, { name, content, defaults }) => {
      const { leads, skipped } = toLeads(content, defaults);
      // Report overlap with what we already hold; the lead itself stays one lead (states are per email).
      const knownBefore = leadsByEmail(db);
      const { lastInsertRowid } = db.prepare('INSERT INTO csv_files (name,uploaded_at,rows,skipped) VALUES (?,?,?,?)').run(String(name), nowIso(), JSON.stringify(leads), JSON.stringify(skipped));
      // After the insert, so masked contacts can match these rows by company name.
      const stateOf = stateLookup(db);
      const overlap = counts(leads.map((l) => { const st = stateOf(l.email); return st === 'free' && !knownBefore.has(l.email) ? 'new' : st; }));
      return { id: Number(lastInsertRowid), leads: leads.length, new: overlap.new ?? 0, already_known: overlap, skipped };
    },
  },
  list_csv: {
    description: 'Skedaret CSV: sa lead-e kane dhe ne c\'gjendje jane (te lira, te planifikuara, te importuara, te kontaktuara).',
    input: {},
    run: ({ db }) => {
      const state = new Map(leadStates(db).map((l) => [l.email, l.state]));
      return db.prepare('SELECT id, name, uploaded_at, rows, skipped FROM csv_files ORDER BY id DESC').all().map((r) => {
        const rows = JSON.parse(r.rows);
        const c = counts(rows.map((l) => state.get(l.email)));
        return { id: r.id, name: r.name, uploaded_at: r.uploaded_at, leads: rows.length, skipped: JSON.parse(r.skipped).length,
          free: c.free ?? 0, planned: c.planned ?? 0, imported: c.imported ?? 0, contacted: c.contacted ?? 0, assigned: rows.length - (c.free ?? 0),
          countries: counts(rows.map((l) => l.country || '?')) };
      });
    },
  },
  get_csv: {
    description: 'Lead-et e nje CSV-je, secili me importin ku eshte caktuar (nese eshte).',
    input: { csv_id: int }, required: ['csv_id'],
    run: ({ db }, { csv_id }) => {
      const r = db.prepare('SELECT * FROM csv_files WHERE id=?').get(csv_id);
      if (!r) throw new Error('CSV nuk ekziston');
      const at = db.prepare('SELECT import_id FROM assigned_emails WHERE email=?');
      const state = new Map(leadStates(db).map((l) => [l.email, l]));
      return { id: r.id, name: r.name, skipped: JSON.parse(r.skipped), leads: JSON.parse(r.rows).map((l, i) => ({
        index: i, ...l, import_id: at.get(l.email)?.import_id ?? null, state: state.get(l.email)?.state ?? 'free', account_id: state.get(l.email)?.account_id ?? null })) };
    },
  },
  delete_csv: {
    description: 'Fshin nje CSV (importet e bera mbeten).',
    input: { csv_id: int }, required: ['csv_id'],
    run: ({ db }, { csv_id }) => ({ deleted: db.prepare('DELETE FROM csv_files WHERE id=?').run(csv_id).changes }),
  },
  plan_split: {
    description: 'Ndan lead-et e lira te nje CSV ne pjese (parts = sa pjese, ose size = sa lead-e per pjese). Vetem parashikim.',
    input: { csv_id: int, parts: int, size: int }, required: ['csv_id'],
    run: (ctx, args) => {
      const leads = TOOLS.get_csv.run(ctx, args).leads.filter((l) => l.state === 'free');
      return splitRanges(leads.length, args).map((r, i) => ({ part: i + 1, count: r.to - r.from, emails: leads.slice(r.from, r.to).map((l) => l.email) }));
    },
  },
  import_leads: {
    description: `Krijon nje fushate te RE te ndalur nga lead-et e CSV-se (emails = lista, ose from/to = indekset); nis me campaign_action start.
Explee: project_id + instructions/followup_instructions/language (Explee shkruan tekstin).
ColdRig: ne dergojme offer (1-2000) dhe sequence = [{subject (vetem hapi 1, pa "Re:"; hapat e tjere e trashegojne), body, delay_days 0-60}], deri 10 hapa; project_id nuk duhet.
Variablat ne subject/body: {{firstName}} (first_name), {{company}} (company_name), {{last_name}}, {{job_title}}, {{company_domain}}, {{country}} dhe cdo kolone tjeter e CSV-se si {{emri_i_kolones}}; nje variabel duhet te kete vlere te cdo lead-i ose ColdRig e refuzon (400).
ColdRig dergon me stopOnReply ALWAYS ON (kush pergjigjet nuk merr follow-up; biseden e marrim nga mailbox-i yne) dhe shton vete futerin e cregjistrimit.
Saleshandy: ne dergojme sequence = [{subject (vetem hapi 1, pa "Re:"; hapat e tjere e trashegojne), body, delay_days (hapat 2+: 1-60; hapi 1 del dite 1)}], deri 10 hapa; krijon sequence te pauzuar (stop-on-reply ALWAYS ON, linku i cregjistrimit i vendosur, pa gjurmim hapjesh/klikimesh), nis me campaign_action start; opsionale email_account_ids (mailbox-et e Saleshandy), schedule_id, verify_prospects; offer injorohet; pa preview_only. Mailbox-et e blera nga Saleshandy dergojne vetem email-in e pare dhe follow-up-et; pergjigjet ne i bejme nga mailbox-i yne. Variablat si te ColdRig; ne Saleshandy {{firstName}}, {{companyName}} dhe {{Etiketa}} per fushat e tjera (fushat e munguara krijohen vete).\npreview_only (vetem ColdRig): thirr ColdRig me previewOnly, kthen mostrat e renderuara (3 lead-et e pare), NUK cakton email dhe NUK regjistron import. Bej preview para cdo nisjeje te vertete.`,
    input: {
      csv_id: int, ...acc, project_id: { ...int, description: 'Vetem Explee' }, name: str, emails: { type: 'array', items: str }, from: int, to: int,
      instructions: str, followup_instructions: str, language: { ...str, description: 'p.sh. it, en-US, de, fr, es' },
      offer: { ...str, description: 'Vetem ColdRig: oferta, 1-2000 shkronja' },
      sequence: { type: 'array', description: 'Vetem ColdRig: hapat e email-it', items: { type: 'object', properties: { subject: str, body: str, delay_days: int }, required: ['body'] } },
      timezone: { ...str, description: 'Vetem ColdRig: IANA, p.sh. Europe/Rome (parazgjedhja UTC)' },
      send_window: { type: 'object', description: 'Vetem ColdRig, ne timezone: {start_hour 0-23, end_hour 0-23 (e perfshire), days [0=e diel..6]}; parazgjedhja 8-16 H-P', properties: { start_hour: int, end_hour: int, days: { type: 'array', items: int } } },
      signature: { type: 'object', description: 'Vetem ColdRig: nenshkrimi {name, details, website, logoUrl}', properties: { name: str, details: str, website: str, logoUrl: str } },
      list_source: { ...str, description: 'Vetem ColdRig: nga vjen lista (nje fjali)' },
      email_account_ids: { type: 'array', items: str, description: 'Vetem Saleshandy: ID-te e mailbox-eve (parazgjedhja: mailbox-i i parazgjedhur)' },
      schedule_id: { ...str, description: 'Vetem Saleshandy: ID e orarit' },
      verify_prospects: { type: 'boolean', description: 'Vetem Saleshandy: verifiko email-et gjate importit' },
      preview_only: { type: 'boolean', description: 'Vetem ColdRig: dry run, pa caktuar asgje' },
    },
    required: ['csv_id', 'account_id', 'name'],
    run: (ctx, args) => {
      const provider = assertImportable(ctx.db, args.account_id, 'import_leads');
      if (provider !== 'explee') {
        if (args.preview_only) return previewImport(ctx.db, args, ctx.client(args.account_id));
        const out = createImport(ctx.db, args);
        ctx.startImport(out.import_id, args.account_id);
        return { ...out, status: 'queued' };
      }
      if (args.project_id === undefined || args.project_id === null || args.project_id === '') throw Object.assign(new Error('Mungojne: project_id'), { status: 400 });
      const out = createImport(ctx.db, args);
      ctx.startImport(out.import_id, args.account_id);
      return { ...out, status: 'queued' };
    },
  },
  list_imports: {
    description: 'Historia e importeve (status, fushata e krijuar, rezultati).',
    input: acc,
    run: ({ db }, args) => {
      const w = where(args, { account_id: 'i.account_id' });
      return db.prepare(`SELECT i.id, i.csv_id, i.account_id, a.name AS account, i.project_id, i.name, json_array_length(i.leads) AS leads, i.options, i.status,
        i.task_id, i.campaign_id, i.result, i.error, i.created_at, i.updated_at FROM imports i JOIN accounts a ON a.id=i.account_id ${w.sql} ORDER BY i.id DESC`)
        .all(...w.vals).map((r) => ({ ...r, options: J(r.options), result: J(r.result) }));
    },
  },
  export_csv: {
    description: 'Eksporton si CSV: hot_leads, conversations ose leads e nje CSV-je.',
    input: { what: { type: 'string', enum: ['hot_leads', 'conversations', 'csv'] }, csv_id: int, ...acc }, required: ['what'],
    run: (ctx, args) => {
      const rows = args.what === 'hot_leads' ? TOOLS.list_hot_leads.run(ctx, args)
        : args.what === 'conversations' ? TOOLS.list_conversations.run(ctx, { ...args, limit: 5000 }) : TOOLS.get_csv.run(ctx, args).leads;
      return { csv: toCsv(rows, Object.keys(rows[0] ?? { empty: '' })) };
    },
  },
  explee_request: {
    description: 'Akses i plote ne API-n e ofruesit te llogarise (Explee https://api.explee.com/public/api/docs, Krabat https://app.krabat.ai/api/v1, distribute.you https://api.distribute.you, ColdRig https://api.coldrig.dev, Saleshandy https://open-api.saleshandy.com/v1), me key-n e saj. path fillon me /, p.sh. /autogtm/billing (Explee), /contract (Krabat), /v1/me (distribute), /account (ColdRig), /sequences (Saleshandy). Emri mbetet explee_request per MCP-te ekzistuese.',
    input: { ...acc, method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, path: str, query: { type: 'object' }, body: { type: 'object' }, idempotency_key: str },
    required: ['account_id', 'method', 'path'],
    run: (ctx, { account_id, method, path: p, query, body, idempotency_key }) => ctx.client(account_id)
      .request(method, p, { query, body: method === 'GET' ? undefined : (body ?? {}), headers: idempotency_key ? { 'Idempotency-Key': idempotency_key } : undefined }),
  },
};

Object.assign(TOOLS, ASSIGN_TOOLS, DETAIL_TOOLS, GROUP_TOOLS, STATUS_TOOLS);

/** JSON Schema per tool, for MCP tools/list. */
export function toolList() {
  return Object.entries(TOOLS).map(([name, t]) => ({
    name, description: t.description, inputSchema: { type: 'object', properties: t.input, required: t.required ?? [] },
  }));
}

export async function callTool(ctx, name, args) {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!tool) throw Object.assign(new Error(`Vegel e panjohur: ${name}`), { status: 404 });
  const missing = (tool.required ?? []).filter((k) => args?.[k] === undefined || args[k] === null || args[k] === '');
  if (missing.length > 0) throw Object.assign(new Error(`Mungojne: ${missing.join(', ')}`), { status: 400 });
  return tool.run(ctx, args ?? {});
}
