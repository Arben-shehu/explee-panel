import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDb } from '../db.js';
import { createCrypto } from '../crypto.js';
import { createContext } from '../index.js';
import { callTool } from '../tools.js';
import { createImport } from '../imports.js';
import { createClient } from '../smartlead.js';

const SL_KEY = 'sl_live_secretkey_12345';
const EXPLEE_KEY = 'sk_test_eeeeeeeeeeee5555';

const CATS = [{ id: 1, name: 'Interested', sentiment_type: 'positive' }, { id: 2, name: 'Not Interested', sentiment_type: 'negative' }];
const TABLE = {
  'GET /users/get-by-api-key': { success: true, data: { name: 'Square Software', email: 'x@y.z', plan_details: { plan_type: 'PRO' } } },
  'GET /campaigns': [{ id: 11, name: 'Hotele IT', status: 'ACTIVE' }, { id: 12, name: 'Draft', status: 'DRAFTED' }],
  'GET /leads/fetch-categories': CATS,
  'GET /campaigns/11/analytics': { sent_count: '3', reply_count: '2', total_count: '3', unique_sent_count: '3', campaign_lead_stats: { interested: 1 } },
  'GET /campaigns/12/analytics': { sent_count: '0', reply_count: '0', total_count: '0', campaign_lead_stats: {} },
  'GET /campaigns/11/statistics': { data: [
    { lead_email: 'ana@lido.it', sequence_number: 1, email_subject: 'Ciao', sent_time: '2026-12-10T09:00:00Z', reply_time: '2026-12-11T09:00:00Z' },
    { lead_email: 'bob@lido.it', sequence_number: 1, email_subject: 'Ciao', sent_time: '2026-12-10T09:00:00Z', reply_time: '2026-12-11T09:00:00Z' },
    { lead_email: 'bob@lido.it', sequence_number: 2, email_subject: '', sent_time: '2026-12-12T09:00:00Z', reply_time: null },
    { lead_email: 'cy@lido.it', sequence_number: 1, email_subject: 'Ciao', sent_time: '2026-12-10T09:00:00Z', reply_time: null }] },
  'GET /campaigns/11/leads': { data: [
    { lead_category_id: 1, created_at: '2026-12-09T00:00:00Z', lead: { id: 101, first_name: 'Ana', last_name: 'R', email: 'ana@lido.it', company_name: 'Lido Ana' } },
    { lead_category_id: 2, lead: { id: 102, first_name: 'Bob', email: 'bob@lido.it', company_name: 'Lido Bob' } },
    { lead_category_id: null, lead: { id: 103, first_name: 'Cy', email: 'cy@lido.it', company_name: 'Lido Cy' } }] },
  'GET /campaigns/11/leads/101/message-history': { history: [
    { type: 'SENT', stats_id: 's-1', message_id: '<m1>', time: '2026-12-10T09:00:00Z', email_body: '<p>Ciao</p>', subject: 'Ciao' },
    { type: 'REPLY', stats_id: 's-1', message_id: '<m2>', time: '2026-12-11T09:00:00Z', email_body: '<p>Si, mi interessa molto</p>', subject: 'Re: Ciao' }] },
  'POST /campaigns/11/leads/filter': (b) => ({ leads: b.searchText === 'ana@lido.it' ? [{ id: 5, email_lead: { id: 101, email: 'ana@lido.it' } }] : [] }),
  'POST /campaigns/11/status': { ok: true },
  'POST /campaigns/11/reply-email-thread': 'Email added to the queue, will be sent out soon!',
  'POST /campaigns/create': (b) => ({ ok: true, id: 77, name: b.name }),
  'POST /campaigns/77/sequences': { ok: true },
  'POST /campaigns/77/settings': null,
  'POST /campaigns/77/schedule': { ok: true },
  'POST /campaigns/77/email-accounts': { ok: true },
  'POST /campaigns/77/leads': (b) => ({ ok: true, upload_count: b.lead_list.length }),
};

function setup() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    let table;
    let key;
    if (u.host === 'server.smartlead.ai') {
      table = TABLE;
      key = `${init.method} ${u.pathname.replace('/api/v1', '')}`;
      if (init.headers.Authorization !== `Bearer ${SL_KEY}`) return new Response(`{"error":"bad key ${init.headers.Authorization}"}`, { status: 401 });
    } else if (u.host === 'api.explee.com') {
      table = { 'GET /me': { organization: { name: 'Org E' } }, 'GET /autogtm/projects': { projects: [] }, 'GET /autogtm/campaigns': { campaigns: [] },
        'GET /autogtm/hot-leads': { leads: [], has_more: false }, 'GET /autogtm/erased-leads': { data: [], has_more: false }, 'GET /autogtm/billing': { balance_usd: 1 } };
      key = `${init.method} ${u.pathname.replace('/public/api/v1', '')}`;
    } else throw new Error(`rrjet i pa pritur: ${url}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ host: u.host, key, query: Object.fromEntries(u.searchParams), url: String(url), body });
    const v = typeof table[key] === 'function' ? table[key](body) : table[key];
    return v !== undefined ? new Response(JSON.stringify(v)) : new Response('{"error":"nope"}', { status: 404 });
  };
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'ep-')), 'data'));
  const ctx = createContext({ db, crypto: createCrypto('z'.repeat(32)), fetchImpl });
  return { db, ctx, calls };
}

async function sl() {
  const s = setup();
  const c = await callTool(s.ctx, 'add_account', { name: 'S', api_key: SL_KEY, provider: 'smartlead' });
  const e = await callTool(s.ctx, 'add_account', { name: 'E', api_key: EXPLEE_KEY });
  return { ...s, c, e };
}

const waitStatus = async (ctx, id, want) => {
  for (let i = 0; i < 400; i += 1) {
    const r = (await callTool(ctx, 'list_imports', {})).find((x) => x.id === id);
    if (want.includes(r.status)) return r;
    await new Promise((res) => { setTimeout(res, 5); });
  }
  throw new Error(`import ${id} nuk mberriti ${want}`);
};

test('add_account smartlead: verified on /users/get-by-api-key, key never in a URL, response or error', async () => {
  const { ctx, calls, c } = await sl();
  assert.equal(c.provider, 'smartlead');
  assert.equal(c.org, 'Square Software');
  assert.equal(c.plan, 'PRO');
  assert.ok(calls.every((x) => !x.url.includes(SL_KEY)));
  assert.ok(!JSON.stringify([c, await callTool(ctx, 'list_accounts', {})]).includes(SL_KEY));
  const err = await callTool(ctx, 'add_account', { name: 'X', api_key: 'wrong', provider: 'smartlead' }).catch((e) => e);
  assert.match(err.message, /Smartlead 401/);
  // an error body that echoes the key is redacted
  const echo = createClient(SL_KEY, { fetchImpl: async () => new Response(`{"echo":"${SL_KEY}"}`, { status: 500 }) });
  const e2 = await echo.get('/campaigns').catch((e) => e);
  assert.match(e2.message, /Smartlead 500/);
  assert.ok(!e2.message.includes(SL_KEY));
});

test('smartlead sync lands in campaigns, conversations and hot leads with real email and reply text', async () => {
  const { ctx, c } = await sl();
  assert.deepEqual(c.sync.errors, []);
  const camps = await callTool(ctx, 'list_campaigns', { account_id: c.id });
  const run = camps.find((x) => x.name === 'Hotele IT');
  assert.equal([run.emails_sent, run.replies, run.hot_leads, run.sending_now, run.allowed_actions.join()].join('|'), '3|2|1|true|stop');
  assert.equal(camps.find((x) => x.name === 'Draft').allowed_actions[0], 'start');
  const conv = await callTool(ctx, 'list_conversations', { account_id: c.id });
  assert.equal(conv.length, 3);
  const ana = conv.find((x) => x.email === 'ana@lido.it');
  assert.equal([ana.sent_count, ana.reply_count, ana.needs_reply, ana.latest_subject, ana.latest_intent].join('|'), '1|1|1|Ciao|interested');
  assert.equal(conv.find((x) => x.email === 'bob@lido.it').needs_reply, 0); // ne kemi derguar pas pergjigjes se tij
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: c.id });
  assert.deepEqual(hot.map((h) => h.email), ['ana@lido.it']);
  assert.equal(hot[0].why_hot, 'Si, mi interessa molto');
  assert.equal((await callTool(ctx, 'list_projects', { account_id: c.id }))[0].domain, 'smartlead.ai');
});

test('smartlead campaign_action maps start/stop to status START/PAUSED; get_thread and reply use the lead history', async () => {
  const { ctx, calls, c } = await sl();
  const cid = (await callTool(ctx, 'list_campaigns', { account_id: c.id })).find((x) => x.name === 'Hotele IT').id;
  await callTool(ctx, 'campaign_action', { account_id: c.id, campaign_id: cid, action: 'start' });
  assert.deepEqual(calls.findLast((x) => x.key === 'POST /campaigns/11/status').body, { status: 'START' });
  await callTool(ctx, 'campaign_action', { account_id: c.id, campaign_id: cid, action: 'stop' });
  assert.deepEqual(calls.findLast((x) => x.key === 'POST /campaigns/11/status').body, { status: 'PAUSED' });
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: c.id, campaign_id: cid, action: 'archive' }), /vetem start/);
  const t = await callTool(ctx, 'get_thread', { account_id: c.id, campaign_id: cid, person_id: 'ANA@lido.it' });
  assert.deepEqual(t.messages.map((m) => [m.direction, m.body_text]), [['sent', 'Ciao'], ['reply', 'Si, mi interessa molto']]);
  await callTool(ctx, 'reply', { account_id: c.id, campaign_id: cid, person_id: 'ana@lido.it', body_text: 'Grazie\nA presto' });
  const r = calls.findLast((x) => x.key === 'POST /campaigns/11/reply-email-thread');
  assert.deepEqual(r.body, { email_stats_id: 's-1', email_body: 'Grazie<br>\nA presto', to_email: 'ana@lido.it', reply_message_id: '<m2>', add_signature: true });
  await assert.rejects(callTool(ctx, 'reply', { account_id: c.id, campaign_id: cid, person_id: 'zed@lido.it', body_text: 'x' }), /nuk ka lead/);
});

const SEQ = [{ subject: 'Ciao {{firstName}}', body: 'Buongiorno {{company}}, {{job_title}}\nTesto', delay_days: 0 }, { body: 'Follow-up', delay_days: 3 }];
const CSV = 'email,first_name,last_name,job_title,company_name,city\na@x.it,,,,Lido A,Roma\nb@x.it,,,,Lido B,Bari\nc@x.it,,,,Lido C,Pisa';

test('smartlead import creates campaign, sequence, settings with stop-on-reply, leads, and stays drafted', async () => {
  const { ctx, db, calls, c, e } = await sl();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'Titolare', job_title: 'Titolare' } });
  // a@x.it is already reserved by an Explee import: Smartlead must skip it
  db.prepare("INSERT INTO projects (account_id,id,domain,raw) VALUES (?,1,'x','{}')").run(e.id);
  createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E', emails: ['a@x.it'] });
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: c.id, name: 'Reale', sequence: SEQ, timezone: 'Europe/Rome', send_window: { start_hour: 9, end_hour: 17, days: [1, 2] }, email_account_ids: [5, 6] });
  assert.equal(out.leads, 2);
  assert.equal(out.already_assigned_or_contacted, 1);
  const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
  assert.equal(done.status, 'stopped', done.error);
  assert.equal(done.task_id, '77');
  assert.equal(calls.findLast((x) => x.key === 'POST /campaigns/create').body.name, 'Reale');
  const seq = calls.findLast((x) => x.key === 'POST /campaigns/77/sequences').body.sequences;
  assert.deepEqual(seq.map((s) => [s.seq_number, s.subject, s.seq_delay_details.delay_in_days]), [[1, 'Ciao {{first_name}}', 0], [2, '', 3]]);
  assert.equal(seq[0].email_body, 'Buongiorno {{company_name}}, {{job_title}}<br>\nTesto');
  const settings = calls.findLast((x) => x.key === 'POST /campaigns/77/settings').body;
  assert.equal(settings.stop_lead_settings, 'REPLY_TO_AN_EMAIL');
  assert.ok(!settings.track_settings.includes('DONT_TRACK_REPLY_TO_AN_EMAIL'));
  assert.deepEqual(calls.findLast((x) => x.key === 'POST /campaigns/77/schedule').body, { timezone: 'Europe/Rome', days_of_the_week: [1, 2], start_hour: '09:00', end_hour: '17:00', min_time_btw_emails: 3 });
  assert.deepEqual(calls.findLast((x) => x.key === 'POST /campaigns/77/email-accounts').body, { email_account_ids: [5, 6] });
  const addBody = calls.findLast((x) => x.key === 'POST /campaigns/77/leads').body;
  assert.deepEqual(addBody.settings, { return_lead_ids: false, ignore_global_block_list: false, ignore_unsubscribe_list: false, ignore_community_bounce_list: false, ignore_duplicate_leads_in_other_campaign: false });
  const leads = addBody.lead_list;
  assert.deepEqual(leads.map((l) => l.email), ['b@x.it', 'c@x.it']);
  assert.equal(leads[0].custom_fields.job_title, 'Titolare');
  assert.equal(leads[0].custom_fields.city, 'Bari');
  // drafted: never started
  assert.ok(!calls.some((x) => x.key === 'POST /campaigns/77/status'));
  assert.deepEqual(db.prepare('SELECT email FROM assigned_emails WHERE import_id=? ORDER BY email').all(out.import_id).map((r) => r.email), ['b@x.it', 'c@x.it']);
  // Explee can no longer take what Smartlead holds, nor can a second Smartlead import
  assert.throws(() => createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E2', emails: ['b@x.it'] }), /caktuar/);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: c.id, name: 'Dyfish', sequence: SEQ }), /caktuar/);
});

test('smartlead import validates the sequence and refuses preview without reserving emails', async () => {
  const { ctx, db, c } = await sl();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'T', job_title: 'T' } });
  const base = { csv_id: csv.id, account_id: c.id, name: 'V' };
  await assert.rejects(callTool(ctx, 'import_leads', base), /sequence kerkohet/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 'Re: x', body: 'b', delay_days: 0 }] }), /nuk fillon me "Re:"/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: SEQ, email_account_ids: ['x'] }), /email_account_ids/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: SEQ, preview_only: true }), /preview_only nuk ekziston per Smartlead/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
});
