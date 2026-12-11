import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDb } from '../db.js';
import { createCrypto } from '../crypto.js';
import { createContext } from '../index.js';
import { callTool } from '../tools.js';
import { timing } from '../imports.js';

timing.pollMs = 1;
export const KEYS = { A: 'sk_test_aaaaaaaaaaaa1111', B: 'sk_test_bbbbbbbbbbbb2222' };

/** Two fake Explee orgs: A can pay for 2 leads at 3 emails each, B for plenty. */
export function fake() {
  const calls = [];
  const billing = { [KEYS.A]: { balance_usd: 0.30, email_price_usd: 0.04 }, [KEYS.B]: { balance_usd: 100, email_price_usd: 0.04 } };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname.replace('/public/api/v1', '')}`;
    const k = init.headers['X-API-Key'];
    calls.push({ key, k, body: init.body ? JSON.parse(init.body) : undefined });
    const org = k === KEYS.A ? 1 : 2;
    const R = {
      'GET /me': { organization: { name: `Org ${org}` } },
      'GET /autogtm/projects': { projects: [{ id: org * 10, domain: `o${org}.app` }] },
      'GET /autogtm/campaigns': { campaigns: org === 1 ? [{ id: 900, project_id: 10, name: 'Old', status: 'outreach' }] : [] },
      'GET /autogtm/campaigns/900/analytics': { emails_sent: 1, total_replies: 1, spend_usd: 0.04 },
      'GET /autogtm/campaigns/900/status': { label: 'Active' },
      'GET /autogtm/campaigns/900': { name: 'Old', instructions: 'brief' },
      'GET /autogtm/campaigns/900/emails/performance': { steps: [] },
      'GET /autogtm/campaigns/900/collected-leads': { data: [] },
      'GET /autogtm/projects/10/inbox': { contacts: [{ person_id: 'p9', campaign_id: 900, email: 'sent@l.it', name: '', sent_count: 1, reply_count: 1 },
        { person_id: 'p8', campaign_id: 900, email: null, name: '', sent_count: 1, reply_count: 0 }], has_more: false },
      'GET /autogtm/campaigns/900/inbox/p8': { lead: { name: 'Titolare Lido 3', company_name: 'Lido 3', email: 'l****@l.it' }, messages: [] },
      'GET /autogtm/projects/20/inbox': { contacts: [], has_more: false },
      'GET /autogtm/campaigns/900/inbox/p9': { lead: { name: 'Titolare Lido Sent', company_name: 'Lido Sent', phone: '+39 1' }, messages: [] },
      'GET /autogtm/hot-leads': { leads: [], has_more: false },
      'GET /autogtm/erased-leads': { data: [], has_more: false },
      'GET /autogtm/billing': billing[k],
      'POST /autogtm/campaigns/import': { task_id: 't' },
      'GET /autogtm/campaigns/import/t': { status: 'completed', result: { campaign_id: 950 } },
      'GET /autogtm/campaigns/import/t/rows': { rows: [], has_more: false },
      'POST /autogtm/campaigns/950/stop': {},
      'POST /autogtm/campaigns/900/stop': {},
      'POST /autogtm/campaigns/900/inbox/p9/status': {},
      'POST /autogtm/campaigns/900/inbox/p9/note': {},
      'POST /autogtm/campaigns/900/inbox/p8/status': { __status: 409 },
      'POST /autogtm/campaigns/900/inbox/p8/mark-replied': {},
      'PATCH /autogtm/campaigns/900': {},
    }[key];
    if (R?.__status) return new Response('{"detail":"no"}', { status: R.__status });
    return R ? new Response(JSON.stringify(R)) : new Response('{}', { status: 404 });
  };
  return { calls, fetchImpl };
}

export async function setup() {
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'ep-')), 'data'));
  const fx = fake();
  const ctx = createContext({ db, crypto: createCrypto('k'.repeat(32)), fetchImpl: fx.fetchImpl });
  await callTool(ctx, 'add_account', { name: 'A', api_key: KEYS.A });
  await callTool(ctx, 'add_account', { name: 'B', api_key: KEYS.B });
  const rows = ['sent@l.it', 'old@l.it', ...Array.from({ length: 8 }, (_, i) => `l${i}@l.it`)];
  const csv = `email,first_name,last_name,job_title,company_name,country,phone,municipality\n${rows.map((e, i) => `${e},Titolare,Lido ${i},Titolare,Lido ${i},it,+39 ${i},Rimini`).join('\n')}\n`;
  const up = await callTool(ctx, 'upload_csv', { name: 'italy.csv', content: csv });
  return { db, fx, ctx, up };
}

