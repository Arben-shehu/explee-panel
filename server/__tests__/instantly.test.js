import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDb } from '../db.js';
import { createCrypto } from '../crypto.js';
import { createContext } from '../index.js';
import { callTool } from '../tools.js';
import { createImport } from '../imports.js';
import { batches, campaignBody, importOptions } from '../instantly.js';

const KEY = 'ins_test_key_00000000dddd';
const EXPLEE_KEY = 'sk_test_0000000000001234';
const CID = '11111111-1111-4111-8111-111111111111';
const CID2 = '22222222-2222-4222-8222-222222222222';
const NEW = '33333333-3333-4333-8333-333333333333';

const ANA_MAILS = [
  { id: 'e1', ue_type: 1, lead: 'ana@lido.it', eaccount: 'sales@lookalike.com', from_address_email: 'sales@lookalike.com', subject: 'Ciao', thread_id: 't1', body: { text: 'Ciao' }, timestamp_email: '2026-12-10T08:00:00Z' },
  { id: 'e2', ue_type: 2, lead: 'ana@lido.it', eaccount: 'sales@lookalike.com', from_address_email: 'ana@lido.it', subject: 'Re: Ciao', thread_id: 't1', body: { text: 'Si, mi interessa molto' }, timestamp_email: '2026-12-11T08:00:00Z' },
];

const TABLE = {
  'GET /api/v2/workspaces/current': { id: 'w1', name: 'Square Software', plan_id: 'pid_g_v2' },
  'GET /api/v2/workspace-billing/plan-details': { organization_name: 'Square Software', subscriptions: { outreach: { plan_name: 'Growth Plan V2' } } },
  'GET /api/v2/campaigns': { items: [{ id: CID, name: 'Hotele IT', status: 1 }, { id: CID2, name: 'Pauzuar', status: 2 }] },
  'GET /api/v2/campaigns/analytics': [
    { campaign_id: CID, campaign_name: 'Hotele IT', campaign_status: 1, leads_count: 3, contacted_count: 3, emails_sent_count: 3, reply_count: 2, reply_count_unique: 2 },
    { campaign_id: CID2, campaign_name: 'Pauzuar', campaign_status: 2, leads_count: 5, contacted_count: 0, emails_sent_count: 0, reply_count: 0, reply_count_unique: 0 }],
  'GET /api/v2/emails': (q) => ({ items: q.lead
    ? ANA_MAILS.filter(() => q.lead === 'ana@lido.it').sort((a, b) => (q.sort_order === 'asc' ? 1 : -1) * a.timestamp_email.localeCompare(b.timestamp_email))
    : [{ id: 'e2', ue_type: 2, lead: 'ana@lido.it', eaccount: 'sales@lookalike.com', subject: 'Re: Ciao', content_preview: 'Si, mi interessa molto', timestamp_email: '2026-12-11T08:00:00Z' },
      { id: 'e3', ue_type: 2, lead: 'bob@lido.it', eaccount: 'sales@lookalike.com', subject: 'Re: Ciao', content_preview: 'No grazie', timestamp_email: '2026-12-11T09:00:00Z' }] }),
  'POST /api/v2/leads/list': { items: [
    { id: 'l1', email: 'Ana@Lido.it', first_name: 'Ana', company_name: 'Lido Ana', status: 1, lt_interest_status: 1, email_reply_count: 1, timestamp_last_contact: '2026-12-10T08:00:00Z', timestamp_last_reply: '2026-12-11T08:00:00Z', timestamp_last_interest_change: '2026-12-11T08:05:00Z' },
    { id: 'l2', email: 'bob@lido.it', first_name: 'Bob', company_name: 'Lido Bob', status: 1, lt_interest_status: -1, email_reply_count: 1, timestamp_last_contact: '2026-12-10T09:00:00Z', timestamp_last_reply: '2026-12-11T09:00:00Z' },
    { id: 'l3', email: 'cy@lido.it', first_name: 'Cy', company_name: 'Lido Cy', status: 1, email_reply_count: 0, timestamp_last_contact: '2026-12-10T10:00:00Z', timestamp_last_reply: null }] },
  [`POST /api/v2/campaigns/${CID}/activate`]: { id: CID, status: 1 },
  [`POST /api/v2/campaigns/${CID}/pause`]: { id: CID, status: 2 },
  'POST /api/v2/campaigns': { id: NEW, name: 'Reale', status: 0 },
  'POST /api/v2/leads/add': (b) => ({ status: 'success', total_sent: b.leads.length, leads_uploaded: b.leads.length, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, skipped_count: 0 }),
  'POST /api/v2/emails/reply': { id: 'e9' },
};

function setup(table = TABLE) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.host === 'api.explee.com') {
      const t = { 'GET /me': { organization: { name: 'Org E' } }, 'GET /autogtm/projects': { projects: [] }, 'GET /autogtm/campaigns': { campaigns: [] },
        'GET /autogtm/hot-leads': { leads: [], has_more: false }, 'GET /autogtm/erased-leads': { data: [], has_more: false }, 'GET /autogtm/billing': { balance_usd: 1 } };
      const v = t[`${init.method} ${u.pathname.replace('/public/api/v1', '')}`];
      return v ? new Response(JSON.stringify(v)) : new Response('{}', { status: 404 });
    }
    if (u.host !== 'api.instantly.ai') throw new Error(`rrjet i pa pritur: ${url}`);
    if (init.headers.Authorization !== `Bearer ${KEY}`) return new Response('{}', { status: 401 });
    const key = `${init.method} ${u.pathname}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const query = Object.fromEntries(u.searchParams);
    calls.push({ key, query, body });
    const v = typeof table[key] === 'function' ? table[key](body ?? query) : table[key];
    return v ? new Response(JSON.stringify(v)) : new Response('{"error":"nope"}', { status: 404 });
  };
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'ep-')), 'data'));
  const ctx = createContext({ db, crypto: createCrypto('z'.repeat(32)), fetchImpl });
  return { db, ctx, calls };
}

async function inst(table) {
  const s = setup(table);
  const a = await callTool(s.ctx, 'add_account', { name: 'I', api_key: KEY, provider: 'instantly' });
  const e = await callTool(s.ctx, 'add_account', { name: 'E', api_key: EXPLEE_KEY });
  return { ...s, a, e };
}

const waitStatus = async (ctx, id, want) => {
  for (let i = 0; i < 400; i += 1) {
    const r = (await callTool(ctx, 'list_imports', {})).find((x) => x.id === id);
    if (want.includes(r.status)) return r;
    await new Promise((res) => { setTimeout(res, 5); });
  }
  throw new Error(`import ${id} nuk mberriti ${want}`);
};

const SEQ = [{ subject: 'Ciao {{firstName}}', body: 'Buongiorno {{company}},\n{{job_title}} {{city}}', delay_days: 0 }, { body: 'Follow-up', delay_days: 3 }, { body: 'Ultimo', delay_days: 5 }];
const CSV = 'email,first_name,last_name,job_title,company_name,city\na@x.it,,,,Lido A,Roma\nb@x.it,,,,Lido B,Bari\nc@x.it,,,,Lido C,Pisa';

test('add_account instantly: verified on workspace + plan, key never returned', async () => {
  const { ctx, calls, a } = await inst();
  assert.equal(a.provider, 'instantly');
  assert.equal(a.org, 'Square Software');
  assert.equal(a.plan, 'Growth Plan V2');
  assert.ok(calls.some((x) => x.key === 'GET /api/v2/workspaces/current'));
  assert.ok(!JSON.stringify([a, await callTool(ctx, 'list_accounts', {})]).includes(KEY));
  await assert.rejects(callTool(ctx, 'add_account', { name: 'X', api_key: 'wrong', provider: 'instantly' }), /Instantly 401/);
});

test('instantly sync lands in campaigns, conversations and hot leads with the real email and reply text', async () => {
  const { ctx, a } = await inst();
  assert.deepEqual(a.sync.errors, []);
  const camps = await callTool(ctx, 'list_campaigns', { account_id: a.id });
  const run = camps.find((x) => x.name === 'Hotele IT');
  assert.equal([run.emails_sent, run.replies, run.hot_leads, run.sending_now, run.allowed_actions.join(), run.label].join('|'), '3|2|1|true|stop|active');
  assert.equal(camps.find((x) => x.name === 'Pauzuar').allowed_actions[0], 'start');
  const conv = await callTool(ctx, 'list_conversations', { account_id: a.id });
  assert.equal(conv.length, 3);
  const ana = conv.find((x) => x.email === 'ana@lido.it');
  assert.equal([ana.reply_count, ana.needs_reply, ana.latest_subject, ana.latest_intent].join('|'), '1|1|Re: Ciao|interested');
  assert.equal(conv.find((x) => x.email === 'bob@lido.it').needs_reply, 0); // jo i interesuar: nuk kerkon pergjigje
  assert.equal(conv.find((x) => x.email === 'cy@lido.it').needs_reply, 0);
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: a.id });
  assert.deepEqual(hot.map((h) => h.email), ['ana@lido.it']);
  assert.equal(hot[0].why_hot, 'Si, mi interessa molto');
  assert.equal((await callTool(ctx, 'list_projects', { account_id: a.id }))[0].domain, 'instantly.ai');
  assert.deepEqual((await callTool(ctx, 'sync', { account_id: a.id })).errors, []);
});

test('instantly campaign_action maps start/stop to activate/pause, refuses archive', async () => {
  const { ctx, calls, a } = await inst();
  const cid = (await callTool(ctx, 'list_campaigns', { account_id: a.id })).find((x) => x.name === 'Hotele IT').id;
  await callTool(ctx, 'campaign_action', { account_id: a.id, campaign_id: cid, action: 'start' });
  assert.ok(calls.some((x) => x.key === `POST /api/v2/campaigns/${CID}/activate`));
  await callTool(ctx, 'campaign_action', { account_id: a.id, campaign_id: cid, action: 'stop' });
  assert.ok(calls.some((x) => x.key === `POST /api/v2/campaigns/${CID}/pause`));
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: a.id, campaign_id: cid, action: 'archive' }), /start = activate/);
});

test('instantly get_thread reads the unibox; reply goes through /emails/reply on the last received email', async () => {
  const { ctx, calls, a } = await inst();
  const cid = (await callTool(ctx, 'list_campaigns', { account_id: a.id })).find((x) => x.name === 'Hotele IT').id;
  const thread = await callTool(ctx, 'get_thread', { account_id: a.id, campaign_id: cid, person_id: 'ANA@lido.it' });
  assert.equal(thread.thread_id, 't1');
  assert.deepEqual(thread.messages.map((m) => m.direction), ['outbound', 'inbound']);
  await callTool(ctx, 'reply', { account_id: a.id, campaign_id: cid, person_id: 'ana@lido.it', body_text: 'Grazie\nA presto' });
  const post = calls.findLast((x) => x.key === 'POST /api/v2/emails/reply').body;
  assert.deepEqual([post.eaccount, post.reply_to_uuid, post.subject, post.body.text, post.body.html], ['sales@lookalike.com', 'e2', 'Re: Ciao', 'Grazie\nA presto', 'Grazie<br/>A presto']);
  await assert.rejects(callTool(ctx, 'reply', { account_id: a.id, campaign_id: cid, person_id: 'zed@lido.it', body_text: 'x' }), /mailbox-i yne/);
});

test('instantly import creates a draft campaign with stop_on_reply and our copy, then adds our leads; nothing is activated', async () => {
  const { ctx, db, calls, a, e } = await inst();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'Titolare', job_title: 'Titolare' } });
  // a@x.it is already reserved by an Explee import: Instantly must skip it
  db.prepare("INSERT INTO projects (account_id,id,domain,raw) VALUES (?,1,'x','{}')").run(e.id);
  createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E', emails: ['a@x.it'] });
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: a.id, name: 'Reale', sequence: SEQ, sending_accounts: ['Sales@Lookalike.com'], timezone: 'Europe/Rome', send_window: { start_hour: 9, end_hour: 17, days: [1, 2, 3] } });
  assert.equal(out.leads, 2);
  assert.equal(out.already_assigned_or_contacted, 1);
  const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
  assert.equal(done.status, 'stopped');
  assert.equal(done.task_id, NEW);
  const create = calls.findLast((x) => x.key === 'POST /api/v2/campaigns').body;
  assert.equal(create.stop_on_reply, true);
  assert.deepEqual(create.email_list, ['sales@lookalike.com']);
  assert.deepEqual(create.campaign_schedule.schedules[0].timing, { from: '09:00', to: '18:00' });
  assert.equal(create.campaign_schedule.schedules[0].timezone, 'Europe/Rome');
  assert.deepEqual(create.campaign_schedule.schedules[0].days, { 0: false, 1: true, 2: true, 3: true, 4: false, 5: false, 6: false });
  const steps = create.sequences[0].steps;
  // delay i Instantly = pritja para hapit TJETER: [3, 5, 0]
  assert.deepEqual(steps.map((s) => s.delay), [3, 5, 0]);
  assert.deepEqual(steps[0].variants[0], { subject: 'Ciao {{firstName}}', body: 'Buongiorno {{companyName}},<br/>{{job_title}} {{city}}' });
  assert.equal(steps[1].variants[0].subject, '');
  const add = calls.findLast((x) => x.key === 'POST /api/v2/leads/add').body;
  assert.equal(add.campaign_id, NEW);
  assert.equal(add.skip_if_in_workspace, true, 'never re-add a contact Instantly already holds (unsubscribed, bounced, blocklisted)');
  assert.deepEqual(add.leads.map((l) => l.email), ['b@x.it', 'c@x.it']);
  assert.deepEqual(add.leads[0], { email: 'b@x.it', first_name: 'Titolare', company_name: 'Lido B', last_name: 'Lido B', job_title: 'Titolare', website: 'x.it', custom_variables: { last_name: 'Lido B', job_title: 'Titolare', company_domain: 'x.it', city: 'Bari' } });
  assert.match(add.idempotency_key, /^lm-import-\d+-.+-b1$/);
  assert.ok(!calls.some((x) => /activate$|pause$/.test(x.key)));
  assert.deepEqual(db.prepare('SELECT email FROM assigned_emails WHERE import_id=? ORDER BY email').all(out.import_id).map((r) => r.email), ['b@x.it', 'c@x.it']);
  // Explee can no longer take what Instantly holds, and a second Instantly import finds nothing
  assert.throws(() => createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E2', emails: ['b@x.it'] }), /caktuar/);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: a.id, name: 'Dyfish', sequence: SEQ }), /caktuar/);
});

test('instantly import pauses a campaign that came back active, and validates the sequence', async () => {
  const { ctx, db, calls, a } = await inst({ ...TABLE, 'POST /api/v2/campaigns': { id: NEW, name: 'Reale', status: 1 }, [`POST /api/v2/campaigns/${NEW}/pause`]: { id: NEW, status: 2 } });
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'T', job_title: 'T' } });
  const base = { csv_id: csv.id, account_id: a.id, name: 'V' };
  await assert.rejects(callTool(ctx, 'import_leads', base), /sequence kerkohet/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 'Re: x', body: 'b', delay_days: 0 }] }), /nuk fillon me "Re:"/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: SEQ, sending_accounts: ['nuk-eshte-email'] }), /sending_accounts/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: SEQ, preview_only: true }), /preview_only/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
  const out = await callTool(ctx, 'import_leads', { ...base, sequence: SEQ });
  assert.equal((await waitStatus(ctx, out.import_id, ['stopped', 'failed'])).status, 'stopped');
  assert.ok(calls.some((x) => x.key === `POST /api/v2/campaigns/${NEW}/pause`));
});

test('instantly leads go in batches of at most 1000; stop_on_reply is always in the body', () => {
  const leads = Array.from({ length: 2300 }, (_, i) => i);
  assert.deepEqual(batches(leads).map((b) => b.length), [1000, 1000, 300]);
  const body = campaignBody('n', importOptions({ sequence: SEQ, stop_on_reply: false }));
  assert.equal(body.stop_on_reply, true);
  assert.equal(body.email_list, undefined);
});
