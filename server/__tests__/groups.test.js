import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../tools.js';
import { runImport } from '../imports.js';
import { KEYS, setup } from './helpers.js';

test('one campaign, several accounts: split, launch, sum, start/stop', async () => {
  const { ctx, db, fx } = await setup();
  const g = await callTool(ctx, 'create_group', { name: 'Lidi Italia', country: 'it', account_ids: [1, 2], per_account: 5, emails_per_lead: 3, instructions: 'Brief IT', language: 'it' });
  await callTool(ctx, 'link_campaign', { group_id: g.id, account_id: 1, campaign_id: 900 });
  const dry = await callTool(ctx, 'group_assign', { group_id: g.id });
  assert.deepEqual(dry.plan.map((p) => p.take), [2, 5]);
  await callTool(ctx, 'group_assign', { group_id: g.id, apply: true });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM planned WHERE group_id=?').get(g.id).n, 7);

  const launched = await callTool(ctx, 'group_launch', { group_id: g.id, account_ids: [2] });
  assert.equal(launched[0].leads, 5);
  await runImport(db, launched[0].import_id, ctx.client(2));
  const sent = fx.calls.find((c) => c.key === 'POST /autogtm/campaigns/import' && c.k === KEYS.B).body;
  assert.equal(sent.name, 'Lidi Italia · B');
  assert.equal(sent.instructions, 'Brief IT');

  await callTool(ctx, 'sync', {});
  const [sum] = await callTool(ctx, 'list_groups', {});
  assert.deepEqual(sum.accounts.map((a) => [a.account, a.campaigns.map((c) => c.id), a.planned]), [['A', [900], 2], ['B', [], 0]]);
  assert.equal(sum.totals.emails_sent, 1);

  const stop = await callTool(ctx, 'group_action', { group_id: g.id, action: 'stop', account_ids: [1] });
  assert.deepEqual(stop, [{ campaign_id: 900, ok: true }]);
  const d = await callTool(ctx, 'group_details', { group_id: g.id });
  assert.ok(d.leads.some((l) => l.status === 'planifikuar' && l.account === 'A'));
  assert.ok(d.leads.some((l) => l.account === 'A' && l.status === 'u pergjigj'));

  await callTool(ctx, 'delete_group', { group_id: g.id });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM planned').get().n, 0, 'its plan goes back to free');
});

test('lead status: ours always, Explee when the lead replied', async () => {
  const { ctx, fx } = await setup();
  const replied = await callTool(ctx, 'set_lead_status', { account_id: 1, campaign_id: 900, person_id: 'p9', email: 'sent@l.it', status: 'demo', note: 'thirr te hënën' });
  assert.match(replied.explee, /status Demo/);
  assert.match(replied.explee, /note/);
  assert.deepEqual(fx.calls.find((c) => c.key.endsWith('/p9/status')).body, { status: 'Demo' });

  const notReplied = await callTool(ctx, 'set_lead_status', { account_id: 1, campaign_id: 900, person_id: 'p8', email: 'l1@l.it', status: 'interested' });
  assert.match(notReplied.explee, /vetem ne panel/);
  const called = await callTool(ctx, 'set_lead_status', { account_id: 1, campaign_id: 900, person_id: 'p8', email: 'l1@l.it', status: 'contacted' });
  assert.match(called.explee, /mark-replied/);

  const byId = Object.fromEntries((await callTool(ctx, 'list_conversations', {})).map((c) => [c.person_id, c]));
  assert.equal(byId.p9.crm_status, 'demo');
  assert.equal(byId.p9.note, 'thirr te hënën');
  assert.equal(byId.p8.crm_status, 'contacted');
  assert.equal((await callTool(ctx, 'list_conversations', { crm_status: 'contacted' })).length, 1);
  await assert.rejects(callTool(ctx, 'set_lead_status', { email: 'x@l.it', status: 'nope' }), /panjohur/);
  // A lead never mailed can carry a status too (we call it ourselves).
  const own = await callTool(ctx, 'set_lead_status', { email: 'l5@l.it', status: 'contacted', note: 'WhatsApp' });
  assert.equal(own.explee, null);
});
