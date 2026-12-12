import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openDb } from '../db.js';
import { createCrypto } from '../crypto.js';
import { createContext } from '../index.js';
import { callTool } from '../tools.js';
import { createImport } from '../imports.js';

const KRABAT_KEY = 'kr_test_key_0000000000aaaa';
const DIST_KEY = 'distrib.usr_testkey000000bbbb';
const EXPLEE_KEY = 'sk_test_0000000000001234';
const COLD_KEY = 'cr_test_key_00000000cccc';

const KRABAT = {
  'GET /contract': { plan: { name: 'Growth' }, company_name: 'Square Software', price_per_email_usd: 0.02 },
  'GET /accounts': { accounts: [{ id: 'p1abc', website: 'lido.it', status: 'active' }] },
  'GET /accounts/p1abc': { id: 'p1abc', website: 'lido.it', status: 'active', daily_budget_usd: 5, campaigns: [{ id: 'c1', name: 'Lidi', status: 'active' }] },
  'GET /accounts/p1abc/results': { total: { sends: 3, replies: 2, positive: 1 }, campaigns: [{ campaign_id: 'c1', sends: 3, replies: 2, positive: 1 }] },
  'GET /accounts/p1abc/messages': { messages: [
    { to: 'Ana@Lido.it', subject: 'Ciao', sent_at: '2026-12-10T08:00:00Z', campaign_id: 'c1' },
    { to: 'bob@lido.it', subject: 'Ciao', sent_at: '2026-12-10T09:00:00Z', campaign_id: 'c1' },
    { to: 'cy@lido.it', subject: 'Ciao', sent_at: '2026-12-10T10:00:00Z', campaign_id: 'c1' }] },
  'GET /accounts/p1abc/replies': { replies: [
    { email: 'ana@lido.it', text: 'Si, mi interessa molto', sentiment: 'positive', received_at: '2026-12-11T08:00:00Z', campaign_id: 'c1' },
    { email: 'bob@lido.it', text: 'No grazie', sentiment: 'negative', received_at: '2026-12-11T09:00:00Z', campaign_id: 'c1', answer: 'ok' }] },
  'POST /accounts/p1abc/start': { ok: true },
  'POST /accounts/p1abc/pause': { ok: true },
};

const DIST = {
  'GET /v1/me': { summary: 'x', organization: { id: 'o1', name: 'Square Org' }, brands: [{ id: 'b1', name: 'Square', domain: 'square.al' }], keyScope: 'user' },
  'GET /v1/campaigns': { campaigns: [{ id: 'cmp-1', name: 'Hoteli', status: 'running', brandIds: ['b1'], maxBudgetDailyUsd: '12.5' }] },
  'GET /v1/campaigns/cmp-1/stats': { headline: { sent: 2, positiveReplies: 1 }, recipientStats: { sent: 2, repliesPositive: 1, repliesNegative: 0, repliesNeutral: 0 }, totalCostUsd: 1.5, leadsBuffered: 40, leadsContacted: 2 },
  'GET /v1/email-sequences': { brandId: 'b1', count: 2, nextCursor: null, sequences: [
    { leadId: 'l1', leadEmail: 'Dina@hotel.com', campaignId: 'cmp-1', steps: [{ step: 1, status: 'sent', sentAt: '2026-12-09T10:00:00Z' }, { step: 2, status: 'queued', sentAt: null }] },
    { leadId: 'l2', leadEmail: 'eli@hotel.com', campaignId: 'cmp-1', steps: [{ step: 1, status: 'sent', sentAt: '2026-12-09T11:00:00Z' }] }] },
  'GET /v1/conversations/index': { success: true, conversation: { inboundCount: 1, lastInboundAt: '2026-12-10T12:00:00Z', lastOutboundAt: '2026-12-09T10:00:00Z', messages: [{ subject: 'Re: hello' }] } },
  'GET /v1/leads': { leads: [{ lead: { email: 'dina@hotel.com', firstName: 'Dina', lastName: 'K', company: 'Hotel K' }, status: 'interested', updatedAt: '2026-12-10T12:00:00Z' },
    { lead: { email: 'eli@hotel.com' }, status: 'contacted' }] },
  'GET /v1/conversations': { conversation: { messages: [{ direction: 'inbound', text: 'hi' }] } },
  'POST /v1/campaigns/cmp-1/stop': { campaign: { id: 'cmp-1', status: 'stopped' } },
  'PATCH /v1/brand-campaigns/cmp-1': {},
  'POST /v1/replies': { success: true, status: 'sent', reply: {} },
};

const COLD = {
  'GET /account': { company: 'Square Software', plan: 'live', sendingStopsAt: null },
  'GET /infrastructure-status': { mailboxHealth: [{ address: 'x@lookalike.com', vendorHealth: 'ok' }], nextSteps: [] },
  'GET /campaigns': [{ campaignId: 'cr-1', name: 'Hotele IT', status: 'running', counts: { sent: 3, reply: 2 } }, { campaignId: 'cr-2', name: 'Pauzuar', status: 'paused', counts: { sent: 0, reply: 0 } }],
  'GET /campaigns/cr-1/results': { campaignId: 'cr-1', sent: 3, reply: 2, contacts: 3, contacted: 3, replied: 2, replyRate: 0.6667, positiveReplies: 1, perStep: [] },
  'GET /campaigns/cr-2/results': { campaignId: 'cr-2', sent: 0, reply: 0, contacts: 0, contacted: 0, replied: 0, replyRate: 0, positiveReplies: 0, perStep: [] },
  'GET /inbox': { threads: [{ id: 't-ana', leadEmail: 'Ana@Lido.it', subject: 'Re: Ciao', snippet: 'Si, mi interessa molto', campaignId: 'cr-1' }, { id: 't-bob', leadEmail: 'bob@lido.it', subject: 'Re: Ciao', snippet: 'No grazie' }], nextCursor: null },
  'GET /leads': { nextCursor: null, leads: [
    { leadId: 'l1', email: 'ana@lido.it', firstName: 'Ana', company: 'Lido Ana', campaignId: 'cr-1', interestStatus: 'interested', notes: '', suppressed: false, lastEventTs: 1765440000,
      events: [{ type: 'sent', step: 1, ts: 1765353600 }, { type: 'reply', step: null, ts: 1765440000 }] },
    { leadId: 'l2', email: 'bob@lido.it', firstName: 'Bob', company: 'Lido Bob', campaignId: 'cr-1', interestStatus: 'not_interested', notes: '', suppressed: false, lastEventTs: 1765440000,
      events: [{ type: 'sent', step: 1, ts: 1765353600 }, { type: 'reply', step: null, ts: 1765440000 }, { type: 'sent', step: 2, ts: 1765450000 }] },
    { leadId: 'l3', email: 'cy@lido.it', firstName: 'Cy', company: 'Lido Cy', campaignId: 'cr-1', interestStatus: 'none', notes: '', suppressed: false, lastEventTs: 1765353600,
      events: [{ type: 'sent', step: 1, ts: 1765353600 }] }] },
  'GET /threads/t-ana': { messages: [{ direction: 'outbound', text: 'Ciao' }, { direction: 'inbound', text: 'Si, mi interessa molto' }] },
  'POST /campaigns/cr-1/resume': { resumed: true },
  'POST /campaigns/cr-1/pause': { paused: true },
  'POST /threads/t-ana/reply': { messageId: 'm1', deduplicated: false, copied: false },
  'POST /campaigns': (b) => (b.previewOnly
    ? { preview: true, contacts: b.leads.length, suppressed: 0, duplicatesRemoved: 0, alreadyEmailed: 0, samples: [{ email: b.leads[0].email, steps: [{ step: 1, subject: 'Ciao', body: 'Ciao' }] }] }
    : { campaignId: 'cr-new', contacts: b.leads.length, suppressed: 0, duplicatesRemoved: 0, alreadyEmailed: 0, nextSteps: [] }),
  'POST /campaigns/cr-new/pause': { paused: true },
};

function setup() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const auth = init.headers.Authorization ?? null;
    let table;
    let key;
    if (u.host === 'app.krabat.ai') { table = KRABAT; key = `${init.method} ${u.pathname.replace('/api/v1', '')}`; if (auth !== `Bearer ${KRABAT_KEY}`) return new Response('{}', { status: 401 }); }
    else if (u.host === 'api.distribute.you') { table = DIST; key = `${init.method} ${u.pathname}`; if (auth !== `Bearer ${DIST_KEY}`) return new Response('{}', { status: 401 }); }
    else if (u.host === 'api.coldrig.dev') { table = COLD; key = `${init.method} ${u.pathname}`; if (auth !== `Bearer ${COLD_KEY}`) return new Response('{}', { status: 401 }); }
    else if (u.host === 'api.explee.com') {
      table = { 'GET /me': { organization: { name: 'Org E' } }, 'GET /autogtm/projects': { projects: [] }, 'GET /autogtm/campaigns': { campaigns: [] },
        'GET /autogtm/hot-leads': { leads: [], has_more: false }, 'GET /autogtm/erased-leads': { data: [], has_more: false }, 'GET /autogtm/billing': { balance_usd: 1 } };
      key = `${init.method} ${u.pathname.replace('/public/api/v1', '')}`;
    } else throw new Error(`rrjet i pa pritur: ${url}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ host: u.host, key, query: Object.fromEntries(u.searchParams), body, idem: init.headers['Idempotency-Key'] });
    const v = typeof table[key] === 'function' ? table[key](body) : table[key];
    return v ? new Response(JSON.stringify(v)) : new Response('{"error":"nope"}', { status: 404 });
  };
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'ep-')), 'data'));
  const ctx = createContext({ db, crypto: createCrypto('z'.repeat(32)), fetchImpl });
  return { db, ctx, calls };
}

async function both() {
  const s = setup();
  const k = await callTool(s.ctx, 'add_account', { name: 'K', api_key: KRABAT_KEY, provider: 'krabat' });
  const d = await callTool(s.ctx, 'add_account', { name: 'D', api_key: DIST_KEY, provider: 'distribute' });
  const e = await callTool(s.ctx, 'add_account', { name: 'E', api_key: EXPLEE_KEY });
  return { ...s, k, d, e };
}

test('add_account per provider: verified on the right base, provider stored, key never returned', async () => {
  const { ctx, calls, k, d, e } = await both();
  assert.deepEqual([k.provider, d.provider, e.provider], ['krabat', 'distribute', 'explee']);
  assert.equal(k.org, 'Square Software');
  assert.equal(k.plan, 'Growth');
  assert.equal(d.org, 'Square Org');
  assert.ok(calls.some((c) => c.host === 'app.krabat.ai' && c.key === 'GET /contract'));
  assert.ok(calls.some((c) => c.host === 'api.distribute.you' && c.key === 'GET /v1/me'));
  assert.ok(calls.some((c) => c.host === 'api.explee.com' && c.key === 'GET /me'));
  const all = JSON.stringify([k, d, e, await callTool(ctx, 'list_accounts', {})]);
  for (const key of [KRABAT_KEY, DIST_KEY, EXPLEE_KEY]) assert.ok(!all.includes(key));
  assert.deepEqual((await callTool(ctx, 'list_accounts', {})).map((a) => a.provider), ['krabat', 'distribute', 'explee']);
  await assert.rejects(callTool(ctx, 'add_account', { name: 'X', api_key: 'k', provider: 'nope' }), /Ofrues i panjohur/);
  await assert.rejects(callTool(ctx, 'add_account', { name: 'X', api_key: 'wrong', provider: 'krabat' }), /Krabat 401/);
  await callTool(ctx, 'update_account', { account_id: d.id, api_key: DIST_KEY });
  await assert.rejects(callTool(ctx, 'update_account', { account_id: k.id, api_key: DIST_KEY }), /Krabat 401/);
});

test('krabat sync lands in campaigns, conversations and hot leads', async () => {
  const { ctx, k } = await both();
  assert.deepEqual(k.sync.errors, []);
  const [c] = await callTool(ctx, 'list_campaigns', { account_id: k.id });
  assert.equal(c.name, 'Lidi');
  assert.equal(c.emails_sent, 3);
  assert.equal(c.replies, 2);
  assert.equal(c.hot_leads, 1);
  assert.equal(c.daily_budget_usd, 5);
  assert.equal(c.sending_now, true);
  const conv = await callTool(ctx, 'list_conversations', { account_id: k.id });
  assert.equal(conv.length, 3);
  const ana = conv.find((x) => x.email === 'ana@lido.it');
  assert.equal([ana.sent_count, ana.reply_count, ana.needs_reply].join(), '1,1,1');
  assert.equal(conv.find((x) => x.email === 'bob@lido.it').needs_reply, 0);
  assert.equal((await callTool(ctx, 'list_conversations', { account_id: k.id, filter: 'need_reply' })).length, 1);
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: k.id });
  assert.deepEqual(hot.map((h) => h.email), ['ana@lido.it']);
  assert.match(hot[0].why_hot, /interessa/);
  assert.equal((await callTool(ctx, 'list_projects', { account_id: k.id }))[0].id, 'p1abc');
  const again = await callTool(ctx, 'sync', { account_id: k.id });
  assert.deepEqual(again.errors, []);
  assert.equal((await callTool(ctx, 'list_conversations', { account_id: k.id })).length, 3);
});

test('distribute sync lands in campaigns, conversations and hot leads', async () => {
  const { ctx, d, calls } = await both();
  assert.deepEqual(d.sync.errors, []);
  const [c] = await callTool(ctx, 'list_campaigns', { account_id: d.id });
  assert.equal(c.name, 'Hoteli');
  assert.equal([c.emails_sent, c.replies, c.hot_leads, c.spend_usd, c.daily_budget_usd, c.sending_now].join(), '2,1,1,1.5,12.5,true');
  assert.ok(Number.isInteger(c.id) && Number.isInteger(c.project_id));
  const conv = await callTool(ctx, 'list_conversations', { account_id: d.id });
  assert.equal(conv.length, 2);
  const dina = conv.find((x) => x.email === 'dina@hotel.com');
  assert.equal([dina.sent_count, dina.reply_count, dina.needs_reply, dina.latest_subject].join(), '1,1,1,Re: hello');
  assert.ok(calls.some((x) => x.key === 'GET /v1/conversations/index' && x.query.campaign_id === 'cmp-1'));
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: d.id });
  assert.deepEqual(hot.map((h) => [h.email, h.name, h.company_name]), [['dina@hotel.com', 'Dina K', 'Hotel K']]);
  await callTool(ctx, 'sync', { account_id: d.id });
  assert.equal((await callTool(ctx, 'list_conversations', { account_id: d.id, filter: 'replied' })).length, 2); // mock-u kthen te njejten biseda per te dyja
});

test('campaign_action, get_thread and reply dispatch by provider', async () => {
  const { ctx, calls, k, d } = await both();
  const kc = (await callTool(ctx, 'list_campaigns', { account_id: k.id }))[0].id;
  const dc = (await callTool(ctx, 'list_campaigns', { account_id: d.id }))[0].id;
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: k.id, campaign_id: kc, action: 'start' }), /daily_budget_usd/);
  await callTool(ctx, 'campaign_action', { account_id: k.id, campaign_id: kc, action: 'start', daily_budget_usd: 7 });
  assert.deepEqual(calls.findLast((c) => c.key === 'POST /accounts/p1abc/start').body, { daily_budget_usd: 7 });
  await callTool(ctx, 'campaign_action', { account_id: k.id, campaign_id: kc, action: 'stop' });
  assert.ok(calls.some((c) => c.key === 'POST /accounts/p1abc/pause'));
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: k.id, campaign_id: kc, action: 'archive' }), /vetem start dhe stop/);
  await callTool(ctx, 'campaign_action', { account_id: d.id, campaign_id: dc, action: 'stop' });
  await callTool(ctx, 'campaign_action', { account_id: d.id, campaign_id: dc, action: 'start' });
  assert.ok(calls.some((c) => c.key === 'POST /v1/campaigns/cmp-1/stop'));
  assert.deepEqual(calls.findLast((c) => c.key === 'PATCH /v1/brand-campaigns/cmp-1').body, { status: 'activate' });
  const thread = await callTool(ctx, 'get_thread', { account_id: k.id, campaign_id: kc, person_id: 'ana@lido.it' });
  assert.equal(thread.replies.length, 1);
  assert.equal(thread.sent.length, 1);
  await callTool(ctx, 'get_thread', { account_id: d.id, campaign_id: dc, person_id: 'Dina@hotel.com' });
  assert.deepEqual(calls.findLast((c) => c.key === 'GET /v1/conversations').query, { campaign_id: 'cmp-1', email: 'dina@hotel.com' });
  await assert.rejects(callTool(ctx, 'reply', { account_id: k.id, campaign_id: kc, person_id: 'ana@lido.it', body_text: 'Grazie' }), /app\.krabat\.ai/);
  await callTool(ctx, 'reply', { account_id: d.id, campaign_id: dc, person_id: 'dina@hotel.com', body_text: 'Grazie <3\n\nA presto' });
  assert.deepEqual(calls.findLast((c) => c.key === 'POST /v1/replies').body,
    { campaign_id: 'cmp-1', email: 'dina@hotel.com', body_html: '<p>Grazie &lt;3</p><p>A presto</p>', sent_by: 'human' });
});

test('explee-only tools refuse other providers; explee_request uses the account own base', async () => {
  const { ctx, calls, k, d } = await both();
  const kc = (await callTool(ctx, 'list_campaigns', { account_id: k.id }))[0].id;
  const before = calls.length;
  for (const [name, args] of [
    ['update_campaign_copy', { account_id: k.id, campaign_id: kc, instructions: 'x' }],
    ['translate_message', { account_id: d.id, campaign_id: kc, person_id: 'a@b.c', message_id: 'm' }],
    ['import_leads', { csv_id: 1, account_id: k.id, project_id: 1, name: 'n' }],
    ['campaign_details', { account_id: d.id, campaign_id: kc }],
    ['link_campaign', { group_id: 1, account_id: k.id, campaign_id: kc }],
  ]) await assert.rejects(callTool(ctx, name, args), /vetem per llogari Explee|funksionon vetem/, name);
  assert.equal(calls.length, before);
  await callTool(ctx, 'explee_request', { account_id: k.id, method: 'GET', path: '/contract' });
  await callTool(ctx, 'explee_request', { account_id: d.id, method: 'GET', path: '/v1/me' });
  assert.deepEqual(calls.slice(-2).map((c) => c.host), ['app.krabat.ai', 'api.distribute.you']);
  await assert.rejects(callTool(ctx, 'explee_request', { account_id: k.id, method: 'GET', path: '//evil.com' }), /Path i pavlefshem/);
  // auto-assign never plans leads onto a non-Explee account
  const plan = await callTool(ctx, 'auto_assign', {});
  assert.ok(plan.plan ? plan.plan.every((p) => p.account_id !== k.id && p.account_id !== d.id) : true);
});

test('migration: an old Explee account without the column becomes explee', async () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'ep-')), 'data');
  const first = openDb(dir);
  first.close();
  // Rikrijon skemen e vjeter: accounts pa kolonen provider.
  const raw = new DatabaseSync(path.join(dir, 'panel.db'));
  raw.exec('ALTER TABLE accounts DROP COLUMN provider');
  raw.prepare("INSERT INTO accounts (name,key_enc,key_last4,org_name,created_at) VALUES ('Old','x','1234','Org','2026-01-01')").run();
  raw.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT provider FROM accounts').get().provider, 'explee');
  const ctx = createContext({ db, crypto: createCrypto('z'.repeat(32)), fetchImpl: async () => { throw new Error('no network'); } });
  assert.equal((await callTool(ctx, 'list_accounts', {}))[0].provider, 'explee');
});

// ---- ColdRig ----

async function cold() {
  const s = setup();
  const c = await callTool(s.ctx, 'add_account', { name: 'C', api_key: COLD_KEY, provider: 'coldrig' });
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

test('add_account coldrig: verified on /account, key never returned', async () => {
  const { ctx, calls, c } = await cold();
  assert.equal(c.provider, 'coldrig');
  assert.equal(c.org, 'Square Software');
  assert.equal(c.plan, 'live');
  assert.ok(calls.some((x) => x.host === 'api.coldrig.dev' && x.key === 'GET /account'));
  assert.ok(!JSON.stringify([c, await callTool(ctx, 'list_accounts', {})]).includes(COLD_KEY));
  await assert.rejects(callTool(ctx, 'add_account', { name: 'X', api_key: 'wrong', provider: 'coldrig' }), /ColdRig 401/);
});

test('coldrig sync lands in campaigns, conversations and hot leads with the real email and reply text', async () => {
  const { ctx, c } = await cold();
  assert.deepEqual(c.sync.errors, []);
  const camps = await callTool(ctx, 'list_campaigns', { account_id: c.id });
  const run = camps.find((x) => x.name === 'Hotele IT');
  assert.equal([run.emails_sent, run.replies, run.hot_leads, run.sending_now, run.allowed_actions.join()].join('|'), '3|2|1|true|stop');
  assert.equal(camps.find((x) => x.name === 'Pauzuar').allowed_actions[0], 'start');
  assert.ok(Number.isInteger(run.id) && Number.isInteger(run.project_id));
  const conv = await callTool(ctx, 'list_conversations', { account_id: c.id });
  assert.equal(conv.length, 3);
  const ana = conv.find((x) => x.email === 'ana@lido.it');
  assert.equal([ana.sent_count, ana.reply_count, ana.needs_reply, ana.latest_subject, ana.latest_intent].join('|'), '1|1|1|Re: Ciao|interested');
  assert.equal(conv.find((x) => x.email === 'bob@lido.it').needs_reply, 0); // ne kemi derguar pas pergjigjes se tij
  const hot = await callTool(ctx, 'list_hot_leads', { account_id: c.id });
  assert.deepEqual(hot.map((h) => h.email), ['ana@lido.it']);
  assert.equal(hot[0].why_hot, 'Si, mi interessa molto');
  assert.equal((await callTool(ctx, 'list_projects', { account_id: c.id }))[0].domain, 'coldrig.dev');
  assert.deepEqual((await callTool(ctx, 'sync', { account_id: c.id })).errors, []);
  assert.equal((await callTool(ctx, 'list_conversations', { account_id: c.id })).length, 3);
});

test('coldrig campaign_action maps start/stop to resume/pause, refuses archive; reply goes to the thread', async () => {
  const { ctx, calls, c } = await cold();
  const cid = (await callTool(ctx, 'list_campaigns', { account_id: c.id })).find((x) => x.name === 'Hotele IT').id;
  await callTool(ctx, 'campaign_action', { account_id: c.id, campaign_id: cid, action: 'start' });
  assert.ok(calls.some((x) => x.key === 'POST /campaigns/cr-1/resume'));
  await callTool(ctx, 'campaign_action', { account_id: c.id, campaign_id: cid, action: 'stop' });
  assert.ok(calls.some((x) => x.key === 'POST /campaigns/cr-1/pause'));
  await assert.rejects(callTool(ctx, 'campaign_action', { account_id: c.id, campaign_id: cid, action: 'archive' }), /vetem start = resume/);
  const thread = await callTool(ctx, 'get_thread', { account_id: c.id, campaign_id: cid, person_id: 'ANA@lido.it' });
  assert.equal(thread.thread_id, 't-ana');
  assert.equal(thread.messages.length, 2);
  await callTool(ctx, 'reply', { account_id: c.id, campaign_id: cid, person_id: 'ana@lido.it', body_text: 'Grazie' });
  assert.deepEqual(calls.findLast((x) => x.key === 'POST /threads/t-ana/reply').body, { body: 'Grazie' });
  await assert.rejects(callTool(ctx, 'reply', { account_id: c.id, campaign_id: cid, person_id: 'zed@lido.it', body_text: 'x' }), /nuk ka fije/);
});

const SEQ = [{ subject: 'Ciao {{firstName}}', body: 'Buongiorno {{company}}, {{job_title}}', delay_days: 0 }, { body: 'Follow-up', delay_days: 3 }];
const CSV = 'email,first_name,last_name,job_title,company_name,city\na@x.it,,,,Lido A,Roma\nb@x.it,,,,Lido B,Bari\nc@x.it,,,,Lido C,Pisa';

test('coldrig import preview_only sends previewOnly and assigns nothing', async () => {
  const { ctx, db, calls, c } = await cold();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'Titolare', job_title: 'Titolare' } });
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: c.id, name: 'Test', offer: 'Software per lidi', sequence: SEQ, timezone: 'Europe/Rome', send_window: { start_hour: 9, end_hour: 17, days: [1, 2, 3] }, preview_only: true });
  const post = calls.findLast((x) => x.key === 'POST /campaigns');
  assert.equal(post.body.previewOnly, true);
  assert.equal(post.idem, undefined);
  assert.equal(post.body.stopOnReply, true);
  assert.deepEqual(post.body.sendWindow, { startHour: 9, endHour: 17, days: [1, 2, 3] });
  assert.equal(post.body.timezone, 'Europe/Rome');
  assert.deepEqual(post.body.sequence.map((x) => [x.step, x.subject, x.delayDays]), [[1, 'Ciao {{firstName}}', 0], [2, undefined, 3]]);
  assert.deepEqual(post.body.leads[0], { email: 'a@x.it', firstName: 'Titolare', company: 'Lido A', vars: { last_name: 'Lido A', job_title: 'Titolare', company_domain: 'x.it', city: 'Roma' } });
  assert.equal(out.preview, true);
  assert.equal(out.leads, 3);
  assert.equal(out.samples[0].email, 'a@x.it');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM imports').get().n, 0);
});

test('coldrig real import assigns emails, launches with stopOnReply and a stable key, then pauses', async () => {
  const { ctx, db, calls, c, e } = await cold();
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'Titolare', job_title: 'Titolare' } });
  // a@x.it is already reserved by an Explee import: ColdRig must skip it
  db.prepare("INSERT INTO projects (account_id,id,domain,raw) VALUES (?,1,'x','{}')").run(e.id);
  createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E', emails: ['a@x.it'] });
  const out = await callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: c.id, name: 'Reale', offer: 'Software per lidi', sequence: SEQ });
  assert.equal(out.leads, 2);
  assert.equal(out.already_assigned_or_contacted, 1);
  const done = await waitStatus(ctx, out.import_id, ['stopped', 'failed']);
  assert.equal(done.status, 'stopped');
  assert.equal(done.task_id, 'cr-new');
  const post = calls.findLast((x) => x.key === 'POST /campaigns' && x.body.previewOnly === undefined);
  assert.deepEqual(post.body.leads.map((l) => l.email), ['b@x.it', 'c@x.it']);
  assert.equal(post.body.stopOnReply, true);
  assert.equal(post.idem, `lead-marketing-import-${out.import_id}-${db.prepare('SELECT created_at FROM imports WHERE id=?').get(out.import_id).created_at}`);
  assert.ok(calls.some((x) => x.key === 'POST /campaigns/cr-new/pause'));
  assert.deepEqual(db.prepare('SELECT email FROM assigned_emails WHERE import_id=? ORDER BY email').all(out.import_id).map((r) => r.email), ['b@x.it', 'c@x.it']);
  // and the other way round: Explee can no longer take what ColdRig holds
  assert.throws(() => createImport(db, { csv_id: csv.id, account_id: e.id, project_id: 1, name: 'E2', emails: ['b@x.it'] }), /caktuar/);
  // a second ColdRig import of the same leads finds nothing left
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: c.id, name: 'Dyfish', offer: 'x', sequence: SEQ }), /caktuar/);
});

test('coldrig import validates offer and sequence, refuses other vendors, releases emails on a definite refusal', async () => {
  const { ctx, db, c } = await cold();
  const k = await callTool(ctx, 'add_account', { name: 'K', api_key: KRABAT_KEY, provider: 'krabat' });
  const csv = await callTool(ctx, 'upload_csv', { name: 'l', content: CSV, defaults: { first_name: 'T', job_title: 'T' } });
  const base = { csv_id: csv.id, account_id: c.id, name: 'V' };
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, sequence: SEQ }), /offer kerkohet/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, offer: 'o' }), /sequence kerkohet/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, offer: 'o', sequence: [{ subject: 'Re: x', body: 'b', delay_days: 0 }] }), /nuk fillon me "Re:"/);
  await assert.rejects(callTool(ctx, 'import_leads', { ...base, offer: 'o', sequence: [{ subject: 's', body: 'b', delay_days: 0 }, { body: 'b' }] }), /delay_days/);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: csv.id, account_id: k.id, project_id: 1, name: 'n' }), /Explee ose ColdRig/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 0);
});
