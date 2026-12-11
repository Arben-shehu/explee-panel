import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../tools.js';
import { runImport } from '../imports.js';
import { KEYS, setup } from './helpers.js';

test('upload keeps our extra columns and reports leads already known', async () => {
  const { ctx, up } = await setup();
  assert.equal(up.new, 8, 'sent@l.it replied; l1@l.it (Lido 3) is a masked contact matched by name + mask');
  assert.equal(up.already_known.contacted, 2);
  const again = await callTool(ctx, 'upload_csv', { name: 'again.csv', content: 'email,first_name,last_name,job_title\nl0@l.it,T,L,T\n' });
  assert.equal(again.new, 0);
  assert.equal(again.already_known.free, 1, 'already in another CSV');
  const lead = (await callTool(ctx, 'get_csv', { csv_id: 1 })).leads[2];
  assert.deepEqual([lead.country, lead.extra.phone, lead.extra.municipality], ['IT', '+39 2', 'Rimini']);
});

test('contact names come from Explee, then from our CSV', async () => {
  const { ctx } = await setup();
  const byId = Object.fromEntries((await callTool(ctx, 'list_conversations', {})).map((c) => [c.person_id, c]));
  assert.equal(byId.p9.name, 'Titolare Lido Sent');
  assert.equal(byId.p9.phone, '+39 1');
  assert.equal(byId.p8.email, 'l1@l.it', 'masked contact shows our email');
  assert.equal(byId.p8.ours.municipality, 'Rimini');
});

test('auto_assign: per-account cap, balance cap, never twice', async () => {
  const { ctx, db, fx } = await setup();
  await callTool(ctx, 'register_campaign_leads', { account_id: 1, campaign_id: 900, emails: ['old@l.it'] });
  const dry = await callTool(ctx, 'auto_assign', { per_account: 5, country: 'IT' });
  assert.equal(dry.applied, false);
  assert.equal(dry.free_before, 7, 'contacted (2) + registered (1) are not free');
  assert.deepEqual(dry.plan.map((p) => p.take), [1, 5], 'A pays for 0.30/(0.04*3)=2 minus 1 waiting in Explee, B capped at 5');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM planned').get().n, 0);
  await callTool(ctx, 'auto_assign', { per_account: 5, apply: true });
  const again = await callTool(ctx, 'auto_assign', { per_account: 5, apply: true });
  assert.deepEqual(again.plan.map((p) => p.take), [0, 0], 'caps already filled');
  const pool = await callTool(ctx, 'lead_pool', {});
  assert.deepEqual([pool.free, pool.planned, pool.imported, pool.contacted], [1, 6, 1, 2]);

  // A manual import for A must not take B's planned leads
  const bPlanned = db.prepare('SELECT email FROM planned WHERE account_id=2').all().map((r) => r.email);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: 1, account_id: 1, project_id: 10, name: 'x', emails: bPlanned }), /planifikuar/);

  const imp = await callTool(ctx, 'import_planned', { account_id: 2, project_id: 20, name: 'B Italia', language: 'it' });
  assert.equal(imp.leads, 5);
  await runImport(db, imp.import_id, ctx.client(2));
  const sent = fx.calls.find((c) => c.key === 'POST /autogtm/campaigns/import' && c.k === KEYS.B).body;
  assert.deepEqual(Object.keys(sent.leads[0]).sort(), ['client_ref', 'company_domain', 'company_name', 'email', 'first_name', 'job_title', 'last_name', 'linkedin_url']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM planned WHERE account_id=2').get().n, 0);
  const pool2 = await callTool(ctx, 'lead_pool', {});
  assert.deepEqual([pool2.free, pool2.planned, pool2.imported], [1, 1, 6]);
});

test('account overview and campaign details merge Explee with our data', async () => {
  const { ctx } = await setup();
  await callTool(ctx, 'register_campaign_leads', { account_id: 1, campaign_id: 900, emails: ['old@l.it', 'sent@l.it'] });
  const [a] = await callTool(ctx, 'account_overview', {});
  assert.deepEqual([a.balance_usd, a.emails_sent, a.replies, a.contacted, a.imported], [0.3, 1, 1, 2, 2]);
  const d = await callTool(ctx, 'campaign_details', { account_id: 1, campaign_id: 900 });
  assert.equal(d.definition.instructions, 'brief');
  const byEmail = Object.fromEntries(d.leads.map((l) => [l.email, l]));
  assert.equal(byEmail['old@l.it'].status, 'ne pritje');
  assert.equal(byEmail['old@l.it'].ours.municipality, 'Rimini');
  assert.equal(byEmail['sent@l.it'].status, 'u pergjigj');
  assert.equal(byEmail['sent@l.it'].explee.phone, '+39 1');
  assert.equal(byEmail['l1@l.it'].status, 'derguar', 'masked contact merged with our lead, not listed twice');
  assert.equal(d.leads.length, 3);
});

test('held leads stay out of plans and imports until registered', async () => {
  const { ctx } = await setup();
  await callTool(ctx, 'hold_leads', { emails: ['l0@l.it', 'l2@l.it'], reason: 'ne Explee 900' });
  const plan = await callTool(ctx, 'auto_assign', { per_account: 100 });
  assert.equal(plan.free_before, 6);
  await assert.rejects(callTool(ctx, 'import_leads', { csv_id: 1, account_id: 1, project_id: 10, name: 'x', emails: ['l0@l.it'] }), /caktuar/);
  await callTool(ctx, 'register_campaign_leads', { account_id: 1, campaign_id: 900, emails: ['l0@l.it', 'l2@l.it'] });
  const pool = await callTool(ctx, 'lead_pool', {});
  assert.equal(pool.held, 0);
  assert.equal(pool.imported, 2);
});

