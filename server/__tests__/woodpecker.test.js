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

const WP_KEY = 'wp_test_key_00000000dddd';
const EXPLEE_KEY = 'sk_test_0000000000001234';

const WP = {
  'GET /rest/v2/users': { content: [{ id: 1, name: 'Ed', email: 'owner@square.al', role: 'admin' }], pagination_data: { total_elements: 1 } },
  'GET /rest/v1/campaign_list': (_b, q) => (q.id === '111'
    ? [{ id: 111, name: 'Hotele IT', status: 'RUNNING', stats: { prospects: 3, delivery: 3, sent: 3, replied: 2, interested: 1, emails: [] } }]
    : q.id === '222' ? [{ id: 222, name: 'Draft', status: 'DRAFT', stats: { prospects: 0, sent: 0, replied: 0, interested: 0 } }]
      : [{ id: 111, name: 'Hotele IT', status: 'RUNNING' }, { id: 222, name: 'Draft', status: 'DRAFT' }]),
  'GET /rest/v1/prospects': [
    { id: 1, email: 'Ana@Lido.it', first_name: 'Ana', company: 'Lido Ana', title: 'Titolare', status: 'REPLIED', sent_mails: 1, last_contacted: '2026-12-09T10:00:00+0100', 'last replied': '2026-12-10T10:00:00+0100', interest_level: { level: 'INTERESTED', ai_detected: true } },
    { id: 2, email: 'bob@lido.it', first_name: 'Bob', company: 'Lido Bob', status: 'REPLIED', sent_mails: 1, last_contacted: '2026-12-09T10:00:00+0100', 'last replied': '2026-12-10T11:00:00+0100', interest_level: { level: 'NOT_INTERESTED', ai_detected: false } },
    { id: 3, email: 'cy@lido.it', first_name: 'Cy', company: 'Lido Cy', status: 'ACTIVE', sent_mails: 1, last_contacted: '2026-12-09T10:00:00+0100', interest_level: { level: 'NOT_MARKED' } }],
  'GET /rest/v2/inbox/messages': { content: [
    { id: 9001, prospect_id: 1, bounced: false, stamp: '2026-12-10T09:00:00Z', subject: 'Re: Ciao', body: { html: '<div>Si, mi <b>interessa</b> molto</div>' }, from_email: 'ana@lido.it',
      campaigns: [{ id: 111, name: 'Hotele IT', status: 'RUNNING', prospect: { status: 'RESPONDED', interest_level: { level: 'INTERESTED' }, status_reasons: [] } }] },
    { id: 9002, prospect_id: 2, bounced: false, stamp: '2026-12-10T10:00:00Z', subject: 'Auto: fuori sede', body: { html: '<div>Sono fuori</div>' }, from_email: 'bob@lido.it',
      campaigns: [{ id: 111, prospect: { status: 'PAUSED', status_reasons: [{ reason: 'AUTOREPLIED' }] } }] }], pagination: { previous_page_cursor: null, next_page_cursor: null } },
  'POST /rest/v2/campaigns/111/run': null,
  'POST /rest/v2/campaigns/111/pause': null,
  'GET /rest/v2/mailboxes': [
    { id: 5, type: 'SMTP', details: { email: 'a@vendor-domain.com', error: null, reconnect_required: false } },
    { id: 6, type: 'IMAP', details: { email: 'a@vendor-domain.com' } },
    { id: 7, type: 'SMTP', details: { email: 'b@vendor-domain.com', error: 'auth failed' } }],
  'POST /rest/v2/campaigns/create-draft': (b) => ({ id: 333, name: b.name, status: 'DRAFT', email_account_ids: b.email_account_ids }),
  'POST /rest/v1/add_prospects_campaign': (b) => ({ prospects: b.prospects.map((p, i) => ({ email: p.email, id: 100 + i })), status: { status: 'OK', code: 'OK', msg: 'OK' } }),
};

function setup(overrides = {}) {
  const calls = [];
  const table = { ...WP, ...overrides };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.host === 'api.woodpecker.co') {
      if (init.headers['x-api-key'] !== WP_KEY) return new Response('{"title":"Unauthorized","status":401}', { status: 401 });
      const key = `${init.method} ${u.pathname}`;
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ key, query: Object.fromEntries(u.searchParams), body, auth: init.headers.Authorization });
      if (!Object.hasOwn(table, key) || table[key] === undefined) return new Response('{"error":"nope"}', { status: 404 });
      const v = typeof table[key] === 'function' ? table[key](body, Object.fromEntries(u.searchParams)) : table[key];
      return v === null ? new Response(null, { status: 200 }) : new Response(JSON.stringify(v));
    }
    if (u.host === 'api.explee.com') {
      const t = { 'GET /me': { organization: { name: 'Org E' } }, 'GET /autogtm/projects': { projects: [] }, 'GET /autogtm/campaigns': { campaigns: [] },
        'GET /autogtm/hot-leads': { leads: [], has_more: false }, 'GET /autogtm/erased-leads': { data: [], has_more: false }, 'GET /autogtm/billing': { balance_usd: 1 } };
      const v = t[`${init.method} ${u.pathname.replace('/public/api/v1', '')}`];
      return v ? new Response(JSON.stringify(v)) : new Response('{}', { status: 404 });
    }
    throw new Error(`rrjet i pa pritur: ${url}`);
  };
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'ep-wp-')), 'data'));
  const ctx = createContext({ db, crypto: createCrypto('z'.repeat(32)), fetchImpl });
  return { db, ctx, calls };
}

async function wp(overrides) {
  const s = setup(overrides);
  const w = await callTool(s.ctx, 'add_account', { name: 'W', api_key: WP_KEY, provider: 'woodpecker' });
  const e = await callTool(s.ctx, 'add_account', { name: 'E', api_key: EXPLEE_KEY });
  return { ...s, w, e };
}

const waitStatus = async (ctx, id, want) => {
  for (let i = 0; i < 400; i += 1) {
    const r = (await callTool(ctx, 'list_imports', {})).find((x) => x.id === id);
    if (want.includes(r.status)) return r;
    await new Promise((res) => { setTimeout(res, 5); });
  }
  throw new Error(`import ${id} nuk mberriti ${want}`);
};

const SEQ = [{ subject: 'Ciao {{firstName}}', body: 'Buongiorno {{company}}, {{job_title}} a {{city}}\n\nCiao {{zona}}', delay_days: 0 }, { body: 'Follow-up', delay_days: 3 }];
const CSV = 'email,first_name,last_name,job_title,company_name,city,zona\na@x.it,,,,Lido A,Roma,Nord\nb@x.it,,,,Lido B,Bari,Sud\nc@x.it,,,,Lido C,Pisa,Est';

test('add_account woodpecker: verified on /v2/users with x-api-key (no Bearer), key never returned', async () => {
  const { ctx, calls, w } = await wp();
  assert.equal(w.provider, 'woodpecker');
  assert.equal(w.org, 'owner@square.al');
  assert.ok(calls.some((x) => x.key === 'GET /rest/v2/users'));
  assert.ok(calls.every((x) => x.auth === undefined));
  assert.ok(!JSON.stringify([w, await callTool(ctx, 'list_accounts', {})]).includes(WP_KEY));
  await assert.rejects(callTool(ctx, 'add_account', { name: 'X', api_key: 'wrong', provider: 'woodpecker' }), /Woodpecker 401/);
});

test('woodpecker sync lands in campaigns, conversations and hot leads with the real email and reply text', async () => {
  const { ctx, w } = await wp();
  assert.deepEqual(w.sync.errors, []);
  const camps = await callTool(ctx, 'list_campaigns', { account_id: w.id });
  const run = camps.find((x) => x.name === 'Hotele IT');
  assert.equal([run.emails_sent, run.replies, run.hot_leads, run.sending_now].join(), '3,2,1,true');
  assert.deepEqual(run.allowed_actions, ['stop']);
  assert.deepEqual(camps.find((x) => x.name === 'Draft').allowed_actions, ['start']);
  const conv = await callTool(ctx, 'list_conversations', { account_id: w.id });
  assert.equal(conv.length, 3);
  const ana = conv.find((x) => x.email === 'ana@lido.it');
  assert.equal([ana.sent_count, ana.reply_count, ana.needs_reply].join(), '1,1,1');
  assert.equal(ana.latest_subject, 'Re: Ciao');
  assert.equal(conv.find((x) => x.email === 'bob@lido.it').needs_reply, 0);
  assert.equal(conv.find((x) => x.email === 'cy@lido.it').reply_count, 0);
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: w.id });
  assert.equal(hot.length, 1);
  assert.equal(hot[0].email, 'ana@lido.it');
  assert.equal(hot[0].why_hot, 'Si, mi interessa molto');
  assert.equal((await callTool(ctx, 'list_projects', { account_id: w.id }))[0].domain, 'woodpecker.co');
});

test('woodpecker campaign_action maps start/stop to run/pause, refuses archive; reply is refused, thread comes from the inbox', async () => {
  const { ctx, calls, w } = await wp();
  const run = (await callTool(ctx, 'list_campaigns', { account_id: w.id })).find((x) => x.name === 'Hotele IT');
  await callTool(ctx, 'campaign_action', { account_id: w.id, campaign_id: run.id, action: 'start' });
  await callTool(ctx, 'campaign_action', { account_id: w.id, campaign_id: run.id, action: 'stop' });
  assert.ok(calls.some((x) => x.key === 'POST /rest/v2/campaigns/111/run'));
  assert.ok(calls.some((x) => x.key === 'POST /rest/v2/campaigns/111/pause'));
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: w.id, campaign_id: run.id, action: 'archive' }), /nuk mbeshtet/);
  const before = calls.length;
  await assert.rejects(callTool(ctx, 'reply', { account_id: w.id, campaign_id: run.id, person_id: 'ana@lido.it', body_text: 'ciao' }), /mailbox-i yne/);
  assert.ok(!calls.slice(before).some((x) => x.key.includes('/reply')));
  const t = await callTool(ctx, 'get_thread', { account_id: w.id, campaign_id: run.id, person_id: 'ana@lido.it' });
  assert.equal(t.messages.length, 1);
  assert.equal(t.messages[0].text.trim(), 'Si, mi interessa molto');
  assert.equal(calls.findLast((x) => x.key === 'GET /rest/v2/inbox/messages').query.campaign_ids, '111');
});

test('woodpecker import: no preview, draft with our sequence, mapped variables, GDPR unsubscribe, prospects added, other providers keep their emails', async () => {
  const { ctx, db, calls, w, e } = await wp();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'Titolare', job_title: 'Titolare' } });
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: w.id, name: 'T', sequence: SEQ, preview_only: true }), /preview_only nuk ekziston per Woodpecker/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
  // a@x.it is already reserved by an Explee import: Woodpecker must skip it
  db.prepare("INSERT INTO projects (account_id,id,domain,raw) VALUES (?,1,'x','{}')").run(e.id);
  createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E', emails: ['a@x.it'] });
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: w.id, name: 'Reale', sequence: SEQ, timezone: 'Europe/Rome', send_window: { start_hour: 9, end_hour: 17, days: [1, 2] } });
  assert.equal(out.leads, 2);
  assert.equal(out.already_assigned_or_contacted, 1);
  const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
  assert.equal(done.status, 'stopped');
  assert.equal(done.task_id, '333');
  assert.equal(done.result.added, 2);
  const draft = calls.findLast((x) => x.key === 'POST /rest/v2/campaigns/create-draft').body;
  assert.equal(draft.name, `Reale [import ${out.import_id}]`);
  assert.deepEqual(draft.email_account_ids, [5]);
  assert.deepEqual(draft.settings, { timezone: 'Europe/Rome', daily_enroll: 50, gdpr_unsubscribe: true, list_unsubscribe: true });
  assert.equal(draft.steps.type, 'START');
  const s1 = draft.steps.followup;
  assert.equal(s1.type, 'EMAIL');
  assert.deepEqual(s1.delivery_time, { MONDAY: [{ from: '09:00', to: '18:00' }], TUESDAY: [{ from: '09:00', to: '18:00' }] });
  assert.equal(s1.body.versions[0].subject, 'Ciao {{FIRST_NAME}}');
  assert.match(s1.body.versions[0].message, /Buongiorno \{\{COMPANY\}\}, \{\{TITLE\}\} a \{\{CITY\}\}/);
  assert.match(s1.body.versions[0].message, /Ciao \{\{SNIPPET1\}\}/);
  assert.match(s1.body.versions[0].message, /\{\{UNSUBSCRIBE\}\}/);
  const s2 = s1.followup;
  assert.deepEqual(s2.followup_after, { range: 'DAY', value: 3 });
  assert.equal(s2.body.versions[0].subject, null);
  assert.equal(s2.followup, null);
  // created as DRAFT, never run
  assert.ok(!calls.some((x) => x.key.endsWith('/run')));
  const add = calls.findLast((x) => x.key === 'POST /rest/v1/add_prospects_campaign').body;
  assert.equal(add.campaign.campaign_id, 333);
  assert.equal(add.force, undefined);
  assert.deepEqual(add.prospects.map((p) => p.email), ['b@x.it', 'c@x.it']);
  assert.deepEqual(add.prospects[0], { email: 'b@x.it', first_name: 'Titolare', last_name: 'Lido B', company: 'Lido B', title: 'Titolare', website: 'x.it', city: 'Bari', snippet1: 'Sud' });
  assert.deepEqual(db.prepare('SELECT email FROM assigned_emails WHERE import_id=? ORDER BY email').all(out.import_id).map((r) => r.email), ['b@x.it', 'c@x.it']);
  // the other way round, and a second Woodpecker import finds nothing left
  assert.throws(() => createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E2', emails: ['b@x.it'] }), /caktuar/);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: w.id, name: 'Dyfish', sequence: SEQ }), /caktuar/);
});

test('woodpecker import validates the sequence and unknown variables; a definite refusal releases the emails', async () => {
  const { ctx, db, w } = await wp({ 'POST /rest/v2/campaigns/create-draft': undefined });
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'T', job_title: 'T' } });
  const base = { csv_id: csv.id, account_id: w.id, name: 'V' };
  await assert.rejects(callTool(ctx, 'import_leads', base), /sequence kerkohet/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 'Re: x', body: 'b' }] }), /nuk fillon me "Re:"/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 's', body: 'b' }, { body: 'b', delay_days: 0 }] }), /delay_days/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 's {{nuk_ekziston}}', body: 'b' }] }), /nuk eshte kolone/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
  // Woodpecker 404 on create-draft (not transient): emails are released
  const out = await callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 's', body: 'b' }] });
  const done = await waitStatus(ctx, out.import_id, ['failed']);
  assert.match(done.error, /Woodpecker 404/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
});
