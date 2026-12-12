import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDb } from '../db.js';
import { createCrypto } from '../crypto.js';
import { createContext } from '../index.js';
import { callTool } from '../tools.js';
import { createImport, timing } from '../imports.js';

timing.pollMs = 1;
const SH_KEY = 'sh_test_key_00000000dddd';
const EXPLEE_KEY = 'sk_test_0000000000001234';

const SEQS = [{ id: 'SqRun1', title: 'Hotele IT', active: true, steps: [{ id: 'st1', name: 'Step 1' }] }, { id: 'SqOff2', title: 'Pauzuar', active: false, steps: [] }];
const STATS = (sid) => ({ prospects: [sid === 'SqRun1'
  ? { total: '3', contacted: '3', notContacted: '0', replied: '2', interested: '1', meetingBooked: '0' }
  : { total: '0', contacted: '0', notContacted: '0', replied: '0', interested: '0', meetingBooked: '0' }],
emails: { total: sid === 'SqRun1' ? 4 : 0, status: { scheduled: 1, delivered: 2, replied: 2, failed: 0 } } });
const THREADS = [
  { emailThreadId: 'th-ana', subject: 'Re: Ciao', prospect: { email: 'Ana@Lido.it', firstName: 'Ana', lastName: 'K', company: 'Lido Ana' }, category: { key: 'interested' }, snippet: '<p>Si, mi interessa molto</p>', lastEmailAt: '2026-12-11T08:00:00Z' },
  { emailThreadId: 'th-bob', subject: 'Re: Ciao', prospect: { email: 'bob@lido.it' }, category: { key: 'not_interested' }, snippet: 'No grazie', lastEmailAt: '2026-12-11T09:00:00Z' },
  { emailThreadId: 'th-oo', subject: 'Out of office', prospect: { email: 'cy@lido.it' }, category: { key: 'out_of_office' }, snippet: 'Torno lunedi', lastEmailAt: '2026-12-11T10:00:00Z' },
];

const TABLE = {
  'GET /v1/sequences': (q) => ({ message: 'ok', payload: q.page === '1' ? SEQS : [] }),
  'GET /v1/credits': { message: 'ok', payload: { totalCredits: 500 } },
  'POST /v1/analytics/stats': (b) => ({ message: 'ok', payload: STATS(b.sequenceId) }),
  'POST /v1/unified-inbox/emails': (b) => ({ message: 'ok', payload: { emails: b.page === 1 ? THREADS : [] } }),
  'GET /v1/unified-inbox/emails/th-ana': { payload: { emails: [{ direction: 'outbound', content: '<p>Ciao</p>' }, { direction: 'inbound', content: '<p>Si, mi interessa molto</p>' }] } },
  'POST /v1/sequences/status': { payload: { success: 1, failed: 0 } },
  'POST /v1/sequences': (b) => ({ message: 'created', payload: { id: 'SqNew', title: b.title, active: true, steps: [] } }),
  'PATCH /v1/sequences/SqNew/settings': { payload: {} },
  'POST /v1/sequences/SqNew/steps': (b) => ({ payload: { id: `step-${b.absoluteDays}`, name: 'Step', absoluteDays: b.absoluteDays } }),
  'GET /v1/fields': { payload: [{ id: 'f1', label: 'First Name' }, { id: 'f2', label: 'Email' }, { id: 'f3', label: 'Company' }, { id: 'f4', label: 'Last Name' }, { id: 'f5', label: 'Job Title' }, { id: 'f6', label: 'Company Domain' }] },
  'POST /v1/fields': { payload: { id: 'f9', label: 'city' } },
  'POST /v1/sequences/prospects/import-with-field-name': { payload: { requestId: 'req1' } },
  'GET /v1/prospects/import-status/req1': { payload: { isCompleted: true } },
};

function setup() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    let table = TABLE;
    if (u.host === 'api.explee.com') {
      table = { 'GET /me': { organization: { name: 'Org E' } }, 'GET /autogtm/projects': { projects: [] }, 'GET /autogtm/campaigns': { campaigns: [] },
        'GET /autogtm/hot-leads': { leads: [], has_more: false }, 'GET /autogtm/erased-leads': { data: [], has_more: false }, 'GET /autogtm/billing': { balance_usd: 1 } };
    } else if (u.host !== 'open-api.saleshandy.com') throw new Error(`rrjet i pa pritur: ${url}`);
    else {
      assert.equal(init.headers.Authorization, undefined); // Saleshandy: vetem x-api-key
      if (init.headers['x-api-key'] !== SH_KEY) return new Response('{"error":true,"code":1001,"message":"Invalid token"}', { status: 401 });
    }
    const key = `${init.method} ${u.pathname.replace('/public/api/v1', '')}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ host: u.host, key, query: Object.fromEntries(u.searchParams), body });
    const v = typeof table[key] === 'function' ? table[key](body ?? Object.fromEntries(u.searchParams)) : table[key];
    return v ? new Response(JSON.stringify(v)) : new Response('{"error":true,"message":"nope"}', { status: 404 });
  };
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'ep-')), 'data'));
  const ctx = createContext({ db, crypto: createCrypto('z'.repeat(32)), fetchImpl });
  return { db, ctx, calls };
}

async function sales() {
  const s = setup();
  const h = await callTool(s.ctx, 'add_account', { name: 'S', api_key: SH_KEY, provider: 'saleshandy' });
  const e = await callTool(s.ctx, 'add_account', { name: 'E', api_key: EXPLEE_KEY });
  return { ...s, h, e };
}

const waitStatus = async (ctx, id, want) => {
  for (let i = 0; i < 400; i += 1) {
    const r = (await callTool(ctx, 'list_imports', {})).find((x) => x.id === id);
    if (want.includes(r.status)) return r;
    await new Promise((res) => { setTimeout(res, 5); });
  }
  throw new Error(`import ${id} nuk mberriti ${want}`);
};

const SEQ = [{ subject: 'Ciao {{firstName}}', body: 'Buongiorno {{company}}, {{job_title}} & {{city}}\n\nA presto', delay_days: 0 }, { body: 'Follow-up', delay_days: 3 }];
const CSV = 'email,first_name,last_name,job_title,company_name,city\na@x.it,,,,Lido A,Roma\nb@x.it,,,,Lido B,Bari\nc@x.it,,,,Lido C,Pisa';

test('add_account saleshandy: verified with x-api-key on open-api.saleshandy.com, key never returned', async () => {
  const { ctx, calls, h } = await sales();
  assert.equal(h.provider, 'saleshandy');
  assert.equal(h.org, 'Saleshandy');
  assert.equal(h.plan, '500 kredite');
  assert.ok(calls.some((c) => c.host === 'open-api.saleshandy.com' && c.key === 'GET /v1/sequences'));
  assert.ok(!JSON.stringify([h, await callTool(ctx, 'list_accounts', {})]).includes(SH_KEY));
  await assert.rejects(callTool(ctx, 'add_account', { name: 'X', api_key: 'wrong', provider: 'saleshandy' }), /Saleshandy 401/);
});

test('saleshandy sync lands in campaigns, conversations and hot leads with the real email and reply text', async () => {
  const { ctx, h } = await sales();
  assert.deepEqual(h.sync.errors, []);
  const camps = await callTool(ctx, 'list_campaigns', { account_id: h.id });
  const run = camps.find((x) => x.name === 'Hotele IT');
  assert.equal([run.emails_sent, run.replies, run.hot_leads, run.sending_now, run.allowed_actions.join()].join('|'), '3|2|1|true|stop');
  assert.equal(camps.find((x) => x.name === 'Pauzuar').allowed_actions[0], 'start');
  assert.ok(Number.isInteger(run.id) && Number.isInteger(run.project_id));
  const conv = await callTool(ctx, 'list_conversations', { account_id: h.id });
  assert.equal(conv.length, 3);
  const ana = conv.find((x) => x.email === 'ana@lido.it');
  assert.equal([ana.reply_count, ana.needs_reply, ana.latest_subject, ana.latest_intent, ana.name].join('|'), '1|1|Re: Ciao|interested|Ana K');
  assert.equal(conv.find((x) => x.email === 'bob@lido.it').needs_reply, 0);
  assert.equal(conv.find((x) => x.email === 'cy@lido.it').needs_reply, 0);
  assert.equal((await callTool(ctx, 'list_conversations', { account_id: h.id, filter: 'need_reply' })).length, 1);
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: h.id });
  assert.deepEqual(hot.map((x) => x.email), ['ana@lido.it']);
  assert.equal(hot[0].why_hot, 'Si, mi interessa molto');
  assert.equal((await callTool(ctx, 'list_projects', { account_id: h.id }))[0].domain, 'saleshandy.com');
  assert.deepEqual((await callTool(ctx, 'sync', { account_id: h.id })).errors, []);
  assert.equal((await callTool(ctx, 'list_conversations', { account_id: h.id })).length, 3);
});

test('saleshandy campaign_action maps start/stop to resume/pause; thread is read, reply is refused', async () => {
  const { ctx, calls, h } = await sales();
  const cid = (await callTool(ctx, 'list_campaigns', { account_id: h.id })).find((x) => x.name === 'Hotele IT').id;
  await callTool(ctx, 'campaign_action', { account_id: h.id, campaign_id: cid, action: 'start' });
  assert.deepEqual(calls.findLast((x) => x.key === 'POST /v1/sequences/status').body, { sequenceIds: ['SqRun1'], status: 'resume' });
  await callTool(ctx, 'campaign_action', { account_id: h.id, campaign_id: cid, action: 'stop' });
  assert.deepEqual(calls.findLast((x) => x.key === 'POST /v1/sequences/status').body, { sequenceIds: ['SqRun1'], status: 'pause' });
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: h.id, campaign_id: cid, action: 'archive' }), /vetem start = resume/);
  const thread = await callTool(ctx, 'get_thread', { account_id: h.id, campaign_id: cid, person_id: 'ANA@lido.it' });
  assert.equal(thread.thread_id, 'th-ana');
  assert.equal(thread.emails.length, 2);
  assert.equal(calls.findLast((x) => x.key === 'POST /v1/unified-inbox/emails').body.search, 'ana@lido.it');
  const before = calls.length;
  await assert.rejects(callTool(ctx, 'reply', { account_id: h.id, campaign_id: cid, person_id: 'ana@lido.it', body_text: 'Grazie' }), /mailbox-i yne/);
  assert.equal(calls.length, before);
});

test('saleshandy import: our leads and copy, stop-on-reply on, paused, step ids reused', async () => {
  const { ctx, db, calls, h, e } = await sales();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'Titolare', job_title: 'Titolare' } });
  // a@x.it e ka rezervuar nje import Explee: Saleshandy nuk duhet ta marre
  db.prepare("INSERT INTO projects (account_id,id,domain,raw) VALUES (?,1,'x','{}')").run(e.id);
  createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E', emails: ['a@x.it'] });
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: h.id, name: 'P', sequence: SEQ, preview_only: true }), /preview_only nuk ekziston per Saleshandy/);
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: h.id, name: 'Reale', sequence: SEQ });
  assert.equal(out.leads, 2);
  assert.equal(out.already_assigned_or_contacted, 1);
  const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
  assert.equal(done.status, 'stopped');
  assert.equal(done.task_id, 'SqNew');
  assert.equal(calls.find((x) => x.key === 'POST /v1/sequences').body.title, 'Reale');
  const iCreate = calls.findIndex((x) => x.key === 'POST /v1/sequences');
  const iPause = calls.findIndex((x) => x.key === 'POST /v1/sequences/status');
  const iImport = calls.findIndex((x) => x.key === 'POST /v1/sequences/prospects/import-with-field-name');
  assert.ok(iCreate < iPause && iPause < iImport); // pauzuar para se te hyjne lead-et
  assert.deepEqual(calls[iPause].body, { sequenceIds: ['SqNew'], status: 'pause' });
  const settings = calls.find((x) => x.key === 'PATCH /v1/sequences/SqNew/settings').body.settings;
  assert.deepEqual(settings.find((s) => s.code === 3), { code: 3, value: '1' }); // stop-on-reply
  assert.ok(settings.find((s) => s.code === 1).value.includes('{{link}}'));
  const steps = calls.filter((x) => x.key === 'POST /v1/sequences/SqNew/steps').map((x) => x.body);
  assert.deepEqual(steps.map((s) => [s.type, s.absoluteDays, s.variants[0].payload.subject]), [['Email', 1, 'Ciao {{firstName}}'], ['Email', 4, 'Ciao {{firstName}}']]);
  assert.equal(steps[0].variants[0].payload.content, '<p>Buongiorno {{companyName}}, {{Job Title}} &amp; {{city}}</p><p>A presto</p>');
  assert.deepEqual(calls.find((x) => x.key === 'POST /v1/fields').body, { label: 'city', fieldType: 'text' });
  const imp = calls[iImport].body;
  assert.equal(imp.stepId, 'step-1');
  assert.equal(imp.conflictAction, 'noUpdate');
  assert.deepEqual(imp.prospectList.map((r) => r.Email), ['b@x.it', 'c@x.it']);
  assert.deepEqual(imp.prospectList[0], { 'First Name': 'Titolare', Email: 'b@x.it', Company: 'Lido B', 'Last Name': 'Lido B', 'Job Title': 'Titolare', 'Company Domain': 'x.it', city: 'Bari' });
  assert.equal(calls.at(-1).key, 'POST /v1/sequences/status'); // mbyll me pauze
  assert.deepEqual(db.prepare('SELECT email FROM assigned_emails WHERE import_id=? ORDER BY email').all(out.import_id).map((r) => r.email), ['b@x.it', 'c@x.it']);
  // Explee nuk mund te marre ate qe mban Saleshandy, dhe nje import i dyte i Saleshandy nuk gjen asgje
  assert.throws(() => createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E2', emails: ['b@x.it'] }), /caktuar/);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: h.id, name: 'Dyfish', sequence: SEQ }), /caktuar/);
});

test('saleshandy import validates the sequence and refuses delay-0 follow-ups', async () => {
  const { ctx, db, h } = await sales();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'T', job_title: 'T' } });
  const base = { csv_id: csv.id, account_id: h.id, name: 'V' };
  await assert.rejects(callTool(ctx, 'import_leads', base), /sequence kerkohet/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 'Re: x', body: 'b' }] }), /nuk fillon me "Re:"/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 's', body: 'b' }, { body: 'b', delay_days: 0 }] }), /delay_days/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
});
