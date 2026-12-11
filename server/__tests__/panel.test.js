import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parseCsv, splitRanges, toLeads } from '../csv.js';
import { createCrypto } from '../crypto.js';
import { checkPath } from '../explee.js';
import { openDb } from '../db.js';
import { createImport, runImport, timing } from '../imports.js';

timing.pollMs = 1;
import { callTool } from '../tools.js';
import { handleMcp } from '../mcp.js';
import { createAuth, createContext, createHandler } from '../index.js';

const KEY = 'sk_test_0000000000001234';

/** A fake Explee: records calls, answers by path. */
function fakeExplee() {
  const calls = [];
  const routes = {
    'GET /me': { organization: { name: 'Org A' }, plan: 'free' },
    'GET /autogtm/projects': { projects: [{ id: 10, domain: 'a.app' }] },
    'GET /autogtm/campaigns': { campaigns: [{ id: 501, project_id: 10, name: 'C1', status: 'outreach' }] },
    'GET /autogtm/campaigns/501/analytics': { emails_sent: 3, total_replies: 1, hot_leads: 1, leads_pool_pending: 7 },
    'GET /autogtm/campaigns/501/status': { label: 'Active', sending_now: true },
    'GET /autogtm/projects/10/inbox': { contacts: [
      { person_id: 'p1', campaign_id: 501, email: 'a@x.it', name: 'A', sent_count: 1, reply_count: 1, needs_reply: true, latest_reply_at: '2026-12-11T08:00:00Z' },
      { person_id: 'p2', campaign_id: 501, email: 'b@x.it', name: 'B', sent_count: 1, reply_count: 0, needs_reply: false, latest_sent_at: '2026-12-11T07:00:00Z' },
    ], has_more: false },
    'GET /autogtm/hot-leads': { leads: [{ person_id: 'p1', campaign_id: 501, became_hot_at: '2026-12-11T08:05:00Z', email: 'a@x.it', why_hot: 'wants demo' }], has_more: false },
    'GET /autogtm/erased-leads': { data: [], next_cursor: 'c1', has_more: false },
    'POST /autogtm/campaigns/import': { task_id: 't1' },
    'GET /autogtm/campaigns/import/t1': { status: 'completed', result: { campaign_id: 777 } },
    'GET /autogtm/campaigns/import/t1/rows': { rows: [{ index: 0, outcome: 'imported', person_id: 'pa' }, { index: 1, outcome: 'skipped', reason: 'already_contacted' }], has_more: false },
    'POST /autogtm/campaigns/777/stop': { ok: true },
  };
  const failures = {}; // key -> how many times to answer 500 first
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname.replace('/public/api/v1', '')}`;
    calls.push({ key, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    if (init.headers['X-API-Key'] !== KEY) return new Response('{"detail":"bad key"}', { status: 401 });
    if (failures[key] > 0) { failures[key] -= 1; return new Response('{"detail":"boom"}', { status: 500 }); }
    const body = routes[key];
    return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('{"detail":"nope"}', { status: 404 });
  };
  return { calls, routes, failures, fetchImpl };
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ep-'));
  const db = openDb(path.join(dir, 'data'));
  const fx = fakeExplee();
  const ctx = createContext({ db, crypto: createCrypto('x'.repeat(32)), fetchImpl: fx.fetchImpl });
  return { dir, db, fx, ctx };
}

test('csv: quotes, semicolons, BOM, dedupe and required columns', () => {
  assert.deepEqual(parseCsv('﻿a;b\n"x;1";"say ""hi"""\r\n'), [['a', 'b'], ['x;1', 'say "hi"']]);
  const { leads, skipped } = toLeads('email,first_name,last_name,job_title\nA@X.it,T,Lido,Owner\na@x.it,T,Dup,Owner\nbad,T,L,O\nc@y.it,,L,O\n');
  assert.equal(leads.length, 1);
  assert.equal(leads[0].email, 'a@x.it');
  assert.equal(leads[0].company_domain, 'x.it');
  assert.deepEqual(skipped.map((s) => s.reason), ['email dublikate ne skedar', 'email i pavlefshem', 'mungon first_name']);
  assert.throws(() => toLeads('email,name\n'), /Mungojne kolonat/);
  const filled = toLeads('email,first_name,last_name,job_title,company_name\nx@l.it,,,,Lido Sole\ny@l.it,,,,\n', { first_name: 'Titolare', last_name: 'Lido', job_title: 'Titolare' }).leads;
  assert.deepEqual(filled.map((l) => [l.first_name, l.last_name, l.job_title]), [['Titolare', 'Lido Sole', 'Titolare'], ['Titolare', 'Lido', 'Titolare']]);
});

test('split ranges cover every row once', () => {
  assert.deepEqual(splitRanges(5, { parts: 2 }), [{ from: 0, to: 3 }, { from: 3, to: 5 }]);
  assert.deepEqual(splitRanges(5, { size: 2 }).map((r) => r.to - r.from), [2, 2, 1]);
});

test('crypto round trip and pinned API path', () => {
  const c = createCrypto('y'.repeat(32));
  assert.equal(c.decrypt(c.encrypt(KEY)), KEY);
  for (const bad of ['//evil.com/x', 'http://evil', '/a/../b', '/a b']) assert.throws(() => checkPath(bad));
  assert.equal(checkPath('/autogtm/billing'), '/autogtm/billing');
});

test('data dir and db are private', () => {
  const { dir } = setup();
  assert.equal(statSync(path.join(dir, 'data')).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(dir, 'data', 'panel.db')).mode & 0o777, 0o600);
});

test('add account syncs; keys never come back', async () => {
  const { ctx, db } = setup();
  const added = await callTool(ctx, 'add_account', { name: 'Square', api_key: KEY });
  assert.deepEqual(added.sync.errors, []);
  const accounts = await callTool(ctx, 'list_accounts', {});
  assert.equal(accounts[0].key, '…1234');
  assert.ok(!JSON.stringify(accounts).includes(KEY));
  assert.ok(!db.prepare('SELECT key_enc FROM accounts').get().key_enc.includes(KEY));
  const [c] = await callTool(ctx, 'list_campaigns', {});
  assert.equal(c.emails_sent, 3);
  assert.equal(c.pool_pending, 7);
  assert.equal((await callTool(ctx, 'list_conversations', { filter: 'need_reply' })).length, 1);
  assert.equal((await callTool(ctx, 'list_conversations', { search: 'b@' }))[0].person_id, 'p2');
  assert.equal((await callTool(ctx, 'list_hot_leads', {}))[0].why_hot, 'wants demo');
  assert.equal(db.prepare('SELECT hot_since, erased_cursor FROM accounts').get().hot_since, '2026-12-11T08:05:00Z');
});

test('import: emails go to one import only, campaign is stopped, failure releases', async () => {
  const { ctx, db, fx } = setup();
  await callTool(ctx, 'add_account', { name: 'Square', api_key: KEY });
  const csv = await callTool(ctx, 'upload_csv', { name: 'l.csv', content: 'email,first_name,last_name,job_title,company_domain\na@l.it,T,A,O,l.it\nb@l.it,T,B,O,l.it\nc@l.it,T,C,O,l.it\n' });
  const plan = await callTool(ctx, 'plan_split', { csv_id: csv.id, parts: 2 });
  assert.deepEqual(plan.map((p) => p.count), [2, 1]);

  const first = createImport(db, { csv_id: csv.id, account_id: 1, project_id: 10, name: 'P1', from: 0, to: 2, language: 'it' });
  assert.equal(first.leads, 2);
  const second = createImport(db, { csv_id: csv.id, account_id: 1, project_id: 10, name: 'P2', from: 0, to: 3 });
  assert.equal(second.leads, 1);
  assert.equal(second.already_assigned_or_contacted, 2);

  await runImport(db, first.import_id, ctx.client(1));
  const imp = (await callTool(ctx, 'list_imports', {})).find((i) => i.id === first.import_id);
  assert.equal(imp.status, 'stopped');
  assert.equal(imp.campaign_id, 777);
  assert.deepEqual(imp.result.rows, { imported: 1, 'skipped:already_contacted': 1 });
  const sent = fx.calls.find((c) => c.key === 'POST /autogtm/campaigns/import');
  assert.equal(sent.body.language, 'it');
  assert.equal(sent.body.leads.length, 2);
  assert.ok(sent.headers['Idempotency-Key'].startsWith(`explee-panel-${first.import_id}-`));
  assert.ok(fx.calls.some((c) => c.key === 'POST /autogtm/campaigns/777/stop'));

  delete fx.routes['POST /autogtm/campaigns/import'];
  await runImport(db, second.import_id, ctx.client(1));
  assert.equal(db.prepare('SELECT status FROM imports WHERE id=?').get(second.import_id).status, 'failed');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 2);
});

test('GDPR erasure removes the person from contacts, hot leads and CSVs', async () => {
  const { ctx, db, fx } = setup();
  await callTool(ctx, 'upload_csv', { name: 'l.csv', content: 'email,first_name,last_name,job_title\na@x.it,T,A,O\nz@x.it,T,Z,O\n' });
  await callTool(ctx, 'add_account', { name: 'Square', api_key: KEY });
  fx.routes['GET /autogtm/erased-leads'] = { data: [{ lead_id: 'p1' }], next_cursor: 'c2', has_more: false };
  await callTool(ctx, 'sync', { account_id: 1 });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM contacts WHERE person_id='p1'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM contacts WHERE person_id='p2'").get().n, 1);
  assert.equal(db.prepare('SELECT erased_cursor FROM accounts').get().erased_cursor, 'c2');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM hot_leads WHERE person_id='p1'").get().n, 0);
  assert.deepEqual((await callTool(ctx, 'get_csv', { csv_id: 1 })).leads.map((l) => l.email), ['z@x.it']);
});

test('mcp: initialize, list, call, notification, unknown', async () => {
  const { ctx } = setup();
  const init = await handleMcp(ctx, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  const list = await handleMcp(ctx, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok(list.result.tools.some((t) => t.name === 'explee_request'));
  const call = await handleMcp(ctx, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'add_account', arguments: { name: 'S', api_key: KEY } } });
  assert.equal(call.result.isError, undefined);
  const bad = await handleMcp(ctx, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_thread', arguments: {} } });
  assert.equal(bad.result.isError, true);
  assert.equal(await handleMcp(ctx, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await handleMcp(ctx, { jsonrpc: '2.0', id: 5, method: 'nope' })).error.code, -32601);
});

test('http: login gate, csrf content-type, mcp bearer', async () => {
  const { ctx } = setup();
  const { createServer } = await import('node:http');
  const server = createServer(createHandler({ ctx, auth: createAuth('right-code-0000000000', false, ctx.db), mcpToken: 'm'.repeat(32), trustProxy: false }));
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/api/tools/list_accounts', {})).status, 401);
    assert.equal((await post('/api/login', { code: 'wrong' })).status, 401);
    const login = await post('/api/login', { code: 'right-code-0000000000' });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
    assert.equal((await post('/api/tools/list_accounts', {}, { cookie })).status, 200);
    // A restart (a fresh auth over the same DB) keeps the session.
    const again = createServer(createHandler({ ctx, auth: createAuth('right-code-0000000000', false, ctx.db), mcpToken: 'm'.repeat(32), trustProxy: false }));
    await new Promise((r) => { again.listen(0, '127.0.0.1', r); });
    const res2 = await fetch(`http://127.0.0.1:${again.address().port}/api/tools/list_accounts`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    again.close();
    assert.equal(res2.status, 200);
    assert.ok(!JSON.stringify(ctx.db.prepare('SELECT * FROM sessions').all()).includes(cookie.split('=')[1]), 'only the hash is stored');
    assert.equal((await fetch(`${base}/api/tools/list_accounts`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: `Bearer ${'m'.repeat(32)}` })).status, 200);
  } finally {
    server.close();
  }
});

test('import survives transient errors and never frees emails of a created campaign', async () => {
  const { ctx, db, fx } = setup();
  await callTool(ctx, 'add_account', { name: 'Square', api_key: KEY });
  await callTool(ctx, 'upload_csv', { name: 'l.csv', content: 'email,first_name,last_name,job_title\nq@l.it,T,Q,O\nr@l.it,T,R,O\na@x.it,T,A,O\n' });
  const imp = createImport(db, { csv_id: 1, account_id: 1, project_id: 10, name: 'P' });
  assert.equal(imp.leads, 2, 'a@x.it is already a contact of an account');
  fx.failures['POST /autogtm/campaigns/import'] = 1;
  fx.failures['GET /autogtm/campaigns/import/t1'] = 2;
  fx.failures['POST /autogtm/campaigns/777/stop'] = 99;
  await runImport(db, imp.import_id, ctx.client(1));
  let row = db.prepare('SELECT * FROM imports WHERE id=?').get(imp.import_id);
  assert.equal(row.status, 'created_not_stopped');
  assert.equal(row.campaign_id, 777);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM assigned_emails').get().n, 2);
  assert.equal(fx.calls.filter((c) => c.key === 'POST /autogtm/campaigns/import').length, 2, 'retried with the same key');
  fx.failures['POST /autogtm/campaigns/777/stop'] = 0;
  await runImport(db, imp.import_id, ctx.client(1));
  row = db.prepare('SELECT * FROM imports WHERE id=?').get(imp.import_id);
  assert.equal(row.status, 'stopped');
  assert.equal(JSON.parse(row.leads)[0].person_id, 'pa');
  assert.equal(fx.calls.filter((c) => c.key === 'POST /autogtm/campaigns/import').length, 2, 'no new submit on resume');
});

test('erasure by person_id also clears imports, reservations and skipped rows', async () => {
  const { ctx, db, fx } = setup();
  await callTool(ctx, 'add_account', { name: 'Square', api_key: KEY });
  await callTool(ctx, 'upload_csv', { name: 'l.csv', content: 'email,first_name,last_name,job_title\nq@l.it,T,Q,O\nr@l.it,T,R,O\nq@l.it,T,Q,O\n' });
  const imp = createImport(db, { csv_id: 1, account_id: 1, project_id: 10, name: 'P' });
  await runImport(db, imp.import_id, ctx.client(1));
  fx.routes['GET /autogtm/erased-leads'] = { data: [{ lead_id: 'pa' }], next_cursor: 'c9', has_more: false };
  await callTool(ctx, 'sync', { account_id: 1 });
  const dump = JSON.stringify([db.prepare('SELECT * FROM imports').all(), db.prepare('SELECT * FROM csv_files').all(), db.prepare('SELECT * FROM assigned_emails').all()]);
  assert.ok(!dump.includes('q@l.it'), dump);
  assert.ok(dump.includes('r@l.it'));
});

