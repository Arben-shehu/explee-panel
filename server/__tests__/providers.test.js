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

const KRABAT_KEY = 'kr_test_key_0000000000aaaa';
const DIST_KEY = 'distrib.usr_testkey000000bbbb';
const EXPLEE_KEY = 'sk_test_0000000000001234';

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

function setup() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const auth = init.headers.Authorization ?? null;
    let table;
    let key;
    if (u.host === 'app.krabat.ai') { table = KRABAT; key = `${init.method} ${u.pathname.replace('/api/v1', '')}`; if (auth !== `Bearer ${KRABAT_KEY}`) return new Response('{}', { status: 401 }); }
    else if (u.host === 'api.distribute.you') { table = DIST; key = `${init.method} ${u.pathname}`; if (auth !== `Bearer ${DIST_KEY}`) return new Response('{}', { status: 401 }); }
    else if (u.host === 'api.explee.com') {
      table = { 'GET /me': { organization: { name: 'Org E' } }, 'GET /autogtm/projects': { projects: [] }, 'GET /autogtm/campaigns': { campaigns: [] },
        'GET /autogtm/hot-leads': { leads: [], has_more: false }, 'GET /autogtm/erased-leads': { data: [], has_more: false }, 'GET /autogtm/billing': { balance_usd: 1 } };
      key = `${init.method} ${u.pathname.replace('/public/api/v1', '')}`;
    } else throw new Error(`rrjet i pa pritur: ${url}`);
    calls.push({ host: u.host, key, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : undefined });
    return table[key] ? new Response(JSON.stringify(table[key])) : new Response('{"error":"nope"}', { status: 404 });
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
