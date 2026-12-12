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

const KEY = 'rp_test_key_00000000dddd';
const EXPLEE_KEY = 'sk_test_0000000000001234';

const THREAD = { id: 501, channel: 'email', isRead: false, subject: 'Re: Ciao', bodyPreview: 'Si, mi interessa', lastActivityDate: '2026-12-11T08:00:00Z', isLastMessagePlanned: false,
  contact: { id: 11, email: 'Ana@Lido.it', fullName: 'Ana Lido', companyName: 'Lido Ana', isDeleted: false }, sequence: { id: 7, name: 'Hotele IT' }, category: { id: 2, name: 'Interested' }, hasMeetingIntent: false, status: { state: 'ok' } };
const THREAD_BOB = { ...THREAD, id: 502, subject: 'Re: Ciao', bodyPreview: 'No grazie', contact: { id: 12, email: 'bob@lido.it', isDeleted: false }, category: { id: 3, name: 'Not interested' } };

const MOCK = {
  'GET /v3/whoami': { userId: 1, username: 'edmir', teamId: 2, teamName: 'Square Team', orgId: 3, orgName: 'Square Software' },
  'GET /v3/billing': { subscription: { planName: 'Agency', planType: 'paid', planState: 'customer' } },
  'GET /v3/sequences': { items: [{ id: 7, name: 'Hotele IT', status: 'active', isArchived: false, health: 'healthy' }, { id: 8, name: 'Pauzuar', status: 'paused', isArchived: false, health: 'healthy' }, { id: 9, name: 'E re', status: 'new', isArchived: false }], hasMore: false },
  'POST /v3/sequences/7/stats': { emailOverview: { contacted: 3, delivered: 3, replied: 2, interested: 1, bounced: 0, optedOut: 0, meetingsBooked: 0 } },
  'POST /v3/sequences/8/stats': { emailOverview: { contacted: 0, replied: 0, interested: 0 } },
  'POST /v3/inbox/threads/filter': (b) => ({ items: b.search ? [THREAD, THREAD_BOB].filter((t) => t.contact.email.toLowerCase().includes(b.search)) : [THREAD, THREAD_BOB], hasMore: false }),
  'GET /v3/sequences/7/contacts': { items: [
    { contactId: 11, sequenceId: 7, email: 'ana@lido.it', firstName: 'Ana', lastName: 'Lido', company: 'Lido Ana', statusInSequence: 'finished', isOptedOut: false, meetingStatus: 'none', emailDisposition: { isReplied: true, isBounced: false } },
    { contactId: 12, sequenceId: 7, email: 'bob@lido.it', firstName: 'Bob', company: 'Lido Bob', statusInSequence: 'finished', isOptedOut: false, meetingStatus: 'none', emailDisposition: { isReplied: true, isBounced: false } },
    { contactId: 13, sequenceId: 7, email: 'cy@lido.it', firstName: 'Cy', company: 'Lido Cy', statusInSequence: 'active', isOptedOut: false, meetingStatus: 'none', emailDisposition: { isReplied: false, isBounced: false } }], hasMore: false },
  'GET /v3/sequences/8/contacts': { items: [], hasMore: false },
  'GET /v3/inbox/threads/501/messages': { items: [{ channel: 'email', isOutbound: true, body: 'Ciao' }, { channel: 'email', isOutbound: false, body: '<p>Si, mi interessa molto</p>' }], hasMore: false },
  'GET /v3/inbox/threads/502/messages': { items: [{ channel: 'email', isOutbound: false, body: 'No grazie' }], hasMore: false },
  'POST /v3/sequences/7/start': { id: 7, status: 'active' },
  'POST /v3/sequences/7/pause': { id: 7, status: 'paused' },
  'POST /v3/inbox/threads/501/messages': { channel: 'email', isOutbound: true, body: 'ok' },
  'GET /v3/email-templates/variables': { prospect: { standard: [{ key: 'FirstName' }, { key: 'LastName' }, { key: 'Company' }, { key: 'Title' }, { key: 'Country' }] } },
  'GET /v3/custom-fields': [{ id: 1, title: 'city', fieldType: 'text' }],
  'POST /v3/custom-fields': { id: 2 },
  'POST /v3/sequences': { id: 55, name: 'Reale', status: 'new' },
  'GET /v3/sequences/77': { id: 77, status: 'paused', settings: { emailsCountPerDay: 50, daysToFinishProspect: 5, emailSendingDelaySeconds: 60, dailyThrottling: 100, disableOpensTracking: true, repliesHandlingType: 'continueSending', enableLinksTracking: false } },
  'GET /v3/sequences/78': { id: 78, status: 'active', settings: {} },
  'PATCH /v3/sequences/77': { id: 77 },
  'POST /v3/contacts/import': (b) => ({ items: b.items.map((x, i) => ({ id: 100 + i, status: 'created', enrollment: { status: 'enrolled' } })), enrollment: { enrolled: b.items.length, notEnrolled: 0 }, added: b.items.length, updated: 0, skipped: 0, failed: 0 }),
};

function setup() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    let table;
    let key;
    if (u.host === 'api.reply.io') {
      table = MOCK; key = `${init.method} ${u.pathname}`;
      if (init.headers.Authorization !== `Bearer ${KEY}`) return new Response('{}', { status: 401 });
    } else if (u.host === 'api.explee.com') {
      table = { 'GET /me': { organization: { name: 'Org E' } }, 'GET /autogtm/projects': { projects: [] }, 'GET /autogtm/campaigns': { campaigns: [] },
        'GET /autogtm/hot-leads': { leads: [], has_more: false }, 'GET /autogtm/erased-leads': { data: [], has_more: false }, 'GET /autogtm/billing': { balance_usd: 1 } };
      key = `${init.method} ${u.pathname.replace('/public/api/v1', '')}`;
    } else throw new Error(`rrjet i pa pritur: ${url}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ host: u.host, key, query: Object.fromEntries(u.searchParams), body, idem: init.headers['Idempotency-Key'], auth: init.headers.Authorization });
    const v = typeof table[key] === 'function' ? table[key](body) : table[key];
    return v ? new Response(JSON.stringify(v)) : new Response('{"error":"nope"}', { status: 404 });
  };
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'ep-')), 'data'));
  const ctx = createContext({ db, crypto: createCrypto('z'.repeat(32)), fetchImpl });
  return { db, ctx, calls };
}

async function reply() {
  const s = setup();
  const r = await callTool(s.ctx, 'add_account', { name: 'R', api_key: KEY, provider: 'replyio' });
  const e = await callTool(s.ctx, 'add_account', { name: 'E', api_key: EXPLEE_KEY });
  return { ...s, r, e };
}

const waitStatus = async (ctx, id, want) => {
  for (let i = 0; i < 400; i += 1) {
    const x = (await callTool(ctx, 'list_imports', {})).find((y) => y.id === id);
    if (want.includes(x.status)) return x;
    await new Promise((res) => { setTimeout(res, 5); });
  }
  throw new Error(`import ${id} nuk mberriti ${want}`);
};

const SEQ = [{ subject: 'Ciao {{firstName}}', body: 'Buongiorno {{company}},\n{{job_title}} a {{city}}', delay_days: 0 }, { body: 'Follow-up', delay_days: 3 }];
const CSV = 'email,first_name,last_name,job_title,company_name,city\na@x.it,,,,Lido A,Roma\nb@x.it,,,,Lido B,Bari\nc@x.it,,,,Lido C,Pisa';
const upload = (ctx) => callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'Titolare', job_title: 'Titolare' } });

test('add_account replyio: verified on /v3/whoami with Bearer, plan from billing, key never returned', async () => {
  const { ctx, calls, r } = await reply();
  assert.equal(r.provider, 'replyio');
  assert.equal(r.org, 'Square Software');
  assert.equal(r.plan, 'Agency');
  assert.ok(calls.some((x) => x.host === 'api.reply.io' && x.key === 'GET /v3/whoami' && x.auth === `Bearer ${KEY}`));
  assert.ok(!JSON.stringify([r, await callTool(ctx, 'list_accounts', {})]).includes(KEY));
  await assert.rejects(callTool(ctx, 'add_account', { name: 'X', api_key: 'wrong', provider: 'replyio' }), /Reply\.io 401/);
});

test('replyio sync lands in campaigns, conversations and hot leads with the real email and reply text', async () => {
  const { ctx, calls, r } = await reply();
  assert.deepEqual(r.sync.errors, []);
  const camps = await callTool(ctx, 'list_campaigns', { account_id: r.id });
  assert.equal(camps.length, 3);
  const run = camps.find((x) => x.name === 'Hotele IT');
  assert.equal([run.emails_sent, run.replies, run.hot_leads, run.sending_now].join(), '3,2,1,true');
  assert.ok(Number.isInteger(run.id) && Number.isInteger(run.project_id));
  assert.deepEqual(run.allowed_actions, ['stop']);
  assert.deepEqual(camps.find((x) => x.name === 'Pauzuar').allowed_actions, ['start']);
  assert.ok(calls.some((x) => x.key === 'POST /v3/sequences/7/stats' && x.body.filters.dateRangePreset === 'allTime'));
  const conv = await callTool(ctx, 'list_conversations', { account_id: r.id });
  assert.equal(conv.length, 3);
  const ana = conv.find((x) => x.email === 'ana@lido.it');
  assert.equal([ana.reply_count, ana.needs_reply, ana.latest_subject].join(), '1,1,Re: Ciao');
  assert.equal(conv.find((x) => x.email === 'cy@lido.it').reply_count, 0);
  assert.equal((await callTool(ctx, 'list_conversations', { account_id: r.id, filter: 'need_reply' })).length, 2);
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: r.id });
  assert.deepEqual(hot.map((h) => h.email), ['ana@lido.it']);
  assert.match(hot[0].why_hot, /interessa molto/);
  assert.ok(!/<p>/.test(hot[0].why_hot));
  assert.equal((await callTool(ctx, 'list_projects', { account_id: r.id }))[0].domain, 'reply.io');
  assert.deepEqual((await callTool(ctx, 'sync', { account_id: r.id })).errors, []);
});

test('replyio campaign_action maps start/stop, refuses archive; get_thread and reply use the inbox thread', async () => {
  const { ctx, calls, r } = await reply();
  const cid = (await callTool(ctx, 'list_campaigns', { account_id: r.id })).find((x) => x.name === 'Hotele IT').id;
  await callTool(ctx, 'campaign_action', { account_id: r.id, campaign_id: cid, action: 'stop' });
  assert.ok(calls.some((x) => x.key === 'POST /v3/sequences/7/pause'));
  await callTool(ctx, 'campaign_action', { account_id: r.id, campaign_id: cid, action: 'start' });
  assert.ok(calls.some((x) => x.key === 'POST /v3/sequences/7/start'));
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: r.id, campaign_id: cid, action: 'archive' }), /vetem start dhe stop/);
  const t = await callTool(ctx, 'get_thread', { account_id: r.id, campaign_id: cid, person_id: 'Ana@Lido.it' });
  assert.equal(t.thread_id, 501);
  assert.equal(t.messages.length, 2);
  await callTool(ctx, 'reply', { account_id: r.id, campaign_id: cid, person_id: 'ana@lido.it', body_text: 'Grazie' });
  const post = calls.findLast((x) => x.key === 'POST /v3/inbox/threads/501/messages');
  assert.deepEqual(post.body, { channel: 'email', message: 'Grazie', to: { email: 'ana@lido.it' } });
  assert.ok(post.idem);
  await assert.rejects(callTool(ctx, 'reply', { account_id: r.id, campaign_id: cid, person_id: 'zed@lido.it', body_text: 'x' }), /nuk ka fije/);
});

test('replyio import sends our copy with stop-on-reply on, people enrolled, sequence not started; other providers keep their emails', async () => {
  const { ctx, db, calls, r, e } = await reply();
  const csv = await upload(ctx);
  // a@x.it is already reserved by an Explee import: Reply.io must skip it
  db.prepare("INSERT INTO projects (account_id,id,domain,raw) VALUES (?,1,'x','{}')").run(e.id);
  createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E', emails: ['a@x.it'] });
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: r.id, name: 'Reale', sequence: SEQ, email_account_ids: [4, 5] });
  assert.equal(out.leads, 2);
  assert.equal(out.already_assigned_or_contacted, 1);
  const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
  assert.equal(done.status, 'stopped');
  assert.equal(done.task_id, '55');
  const seq = calls.findLast((x) => x.key === 'POST /v3/sequences');
  assert.equal(seq.body.settings.repliesHandlingType, 'markAsFinished');
  assert.deepEqual(seq.body.emailAccounts, [4, 5]);
  assert.deepEqual(seq.body.steps.map((s) => [s.type, s.delayInMinutes, s.variants[0].subject]), [['email', 0, 'Ciao {{FirstName}}'], ['email', 4320, undefined]]);
  assert.equal(seq.body.steps[0].variants[0].message, 'Buongiorno {{Company}},<br>{{Title}} a {{City}}');
  assert.equal(seq.idem, `lead-marketing-import-${out.import_id}-${db.prepare('SELECT created_at FROM imports WHERE id=?').get(out.import_id).created_at}`);
  assert.ok(!calls.some((x) => /\/start$/.test(x.key)), 'sequence must not be started');
  assert.ok(!calls.some((x) => x.key === 'POST /v3/custom-fields'), 'no custom token: city is a standard variable');
  const imp = calls.findLast((x) => x.key === 'POST /v3/contacts/import');
  assert.equal(imp.body.options.sequenceId, 55);
  assert.equal(imp.body.options.overwriteExisting, false);
  assert.deepEqual(imp.body.items.map((i) => i.email), ['b@x.it', 'c@x.it']);
  assert.deepEqual(imp.body.items[0], { email: 'b@x.it', firstName: 'Titolare', lastName: 'Lido B', title: 'Titolare', company: 'Lido B', city: 'Bari' });
  assert.equal(done.result.enrolled, 2);
  assert.deepEqual(db.prepare('SELECT email FROM assigned_emails WHERE import_id=? ORDER BY email').all(out.import_id).map((x) => x.email), ['b@x.it', 'c@x.it']);
  // the other way round, and a second Reply.io import finds nothing left
  assert.throws(() => createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E2', emails: ['b@x.it'] }), /caktuar/);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: r.id, name: 'Dyfish', sequence: SEQ }), /caktuar/);
});

test('replyio import never restores deleted contacts or re-enrolls existing ones, and reports skipped', async () => {
  const { ctx, db, calls, r } = await reply();
  const csv = await upload(ctx);
  const orig = MOCK['POST /v3/contacts/import'];
  MOCK['POST /v3/contacts/import'] = (b) => ({ items: b.items.map((x, i) => ({ id: 100 + i, status: i === 0 ? 'skipped' : 'created' })), added: b.items.length - 1, updated: 0, skipped: 1, failed: 0, enrollment: { enrolled: b.items.length - 1, notEnrolled: 0 } });
  try {
    const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: r.id, name: 'Reale', sequence: SEQ });
    const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
    assert.equal(done.status, 'stopped');
    assert.deepEqual(calls.findLast((x) => x.key === 'POST /v3/contacts/import').body.options, { sequenceId: 55, overwriteExisting: false, skipExisting: true, restoreDeleted: false });
    assert.equal(done.result.skipped, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails WHERE import_id=?').get(out.import_id).n, 3);
  } finally { MOCK['POST /v3/contacts/import'] = orig; }
});

test('replyio import into an existing sequence only adds people and forces stop-on-reply; active sequences are refused', async () => {
  const { ctx, db, calls, r } = await reply();
  const csv = await upload(ctx);
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: r.id, name: 'Ekz', existing_sequence_id: 77 });
  const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
  assert.equal(done.status, 'stopped');
  assert.ok(!calls.some((x) => x.key === 'POST /v3/sequences'));
  assert.equal(calls.findLast((x) => x.key === 'PATCH /v3/sequences/77').body.settings.repliesHandlingType, 'markAsFinished');
  assert.equal(calls.findLast((x) => x.key === 'POST /v3/contacts/import').body.options.sequenceId, 77);
  assert.ok(!calls.some((x) => /\/start$/.test(x.key)));
  const out2 = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: r.id, name: 'Aktive', existing_sequence_id: 78, emails: ['a@x.it'] }).catch((e) => e);
  assert.ok(out2 instanceof Error, 'all three emails are already taken by the first import');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 3);
});

test('replyio import validates the sequence, refuses preview_only and missing variable values, releases emails on a definite refusal', async () => {
  const { ctx, db, r } = await reply();
  const csv = await upload(ctx);
  const base = { csv_id: csv.id, account_id: r.id, name: 'V' };
  await assert.rejects(callTool(ctx, 'import_leads', base), /sequence kerkohet/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 'Re: x', body: 'b' }] }), /nuk fillon me "Re:"/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 's', body: 'b' }, { body: 'b' }] }), /delay_days/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: SEQ, preview_only: true }), /preview_only nuk ekziston per Reply.io/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: [{ subject: 's', body: 'Mirdita {{mungon}}' }] }), /variabla \{\{mungon\}\}/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
  // Reply.io refuses the sequence (4xx): emails go back to the pool
  const bad = await callTool(ctx, 'import_leads', { ...base, sequence: SEQ, existing_sequence_id: 78 });
  const done = await waitStatus(ctx, bad.import_id, ['failed', 'stopped']);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /eshte aktive/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
});
