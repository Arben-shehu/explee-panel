/**
 * A panel campaign ("group"): ONE campaign run through several Explee accounts.
 * In Explee each account has its own campaign; here they are the parts of one.
 * The group owns the brief, the country and the split rule; its leads are divided
 * between its accounts, and its numbers are the sum of its parts.
 */
import { nowIso, tx } from './db.js';
import { assertExplee, providerOf } from './providers.js';
import { ASSIGN_TOOLS, leadStates } from './assign.js';
import { DETAIL_TOOLS } from './details.js';
import { createImport } from './imports.js';

const J = (v) => (v ? JSON.parse(v) : null);
const int = { type: 'integer' };
const str = { type: 'string' };
const ids = { type: 'array', items: int };
const BRIEF = ['instructions', 'followup_instructions', 'language'];

function group(db, id) {
  const g = db.prepare('SELECT * FROM groups WHERE id=?').get(id);
  if (!g) throw Object.assign(new Error(`Fushata ${id} nuk ekziston`), { status: 404 });
  return { ...g, account_ids: db.prepare('SELECT account_id FROM group_accounts WHERE group_id=? ORDER BY account_id').all(id).map((r) => r.account_id) };
}

/** Explee campaigns that are parts of this group: linked by hand, or created by its imports. */
function parts(db, groupId) {
  return db.prepare(`SELECT DISTINCT account_id, campaign_id FROM (
      SELECT account_id, campaign_id FROM campaign_links WHERE group_id=?
      UNION SELECT account_id, campaign_id FROM imports WHERE group_id=? AND campaign_id IS NOT NULL)`).all(groupId, groupId);
}

function setAccounts(db, groupId, accountIds) {
  db.prepare('DELETE FROM group_accounts WHERE group_id=?').run(groupId);
  const ins = db.prepare('INSERT INTO group_accounts (group_id, account_id) VALUES (?,?)');
  for (const a of accountIds) ins.run(groupId, a);
}

/** One row per account of the group: its Explee campaign(s), numbers, balance and plan. */
function accountRows(db, g) {
  const ps = parts(db, g.id);
  return g.account_ids.map((accountId) => {
    const acc = db.prepare('SELECT name, billing FROM accounts WHERE id=?').get(accountId);
    const camps = ps.filter((p) => p.account_id === accountId)
      .map((p) => db.prepare('SELECT * FROM campaigns WHERE account_id=? AND id=?').get(accountId, p.campaign_id))
      .filter(Boolean).map((c) => ({ id: c.id, name: c.name, status: c.status, analytics: J(c.analytics) ?? {}, live: J(c.live_status) ?? {} }));
    const sum = (k) => camps.reduce((t, c) => t + (Number(c.analytics[k]) || 0), 0);
    return {
      account_id: accountId, account: acc?.name ?? `#${accountId}`, balance_usd: J(acc?.billing)?.balance_usd ?? null,
      campaigns: camps.map((c) => ({ id: c.id, name: c.name, status: c.status, label: c.live.label, detail: c.live.detail, sending_now: c.live.sending_now,
        allowed_actions: c.live.allowed_actions, today: c.live.today?.emails_sent ?? null })),
      emails_sent: sum('emails_sent'), replies: sum('total_replies'), hot_leads: sum('hot_leads'), pending: sum('leads_pool_pending'), spend_usd: sum('spend_usd'),
      planned: db.prepare('SELECT COUNT(*) n FROM planned WHERE account_id=? AND group_id=?').get(accountId, g.id).n,
    };
  });
}

function summary(db, g) {
  const accounts = accountRows(db, g);
  const total = (k) => accounts.reduce((t, a) => t + (Number(a[k]) || 0), 0);
  const { account_ids: _ids, ...rest } = g;
  return {
    ...rest, accounts,
    totals: { emails_sent: total('emails_sent'), replies: total('replies'), hot_leads: total('hot_leads'), pending: total('pending'), spend_usd: total('spend_usd'), planned: total('planned') },
    sending_now: accounts.some((a) => a.campaigns.some((c) => c.sending_now)),
  };
}

export const GROUP_TOOLS = {
  list_groups: {
    description: 'Fushatat e panelit. Cdo fushate punon me disa llogari Explee; jep shumen dhe pjesen e cdo llogarie.',
    input: {},
    run: ({ db }) => db.prepare('SELECT id FROM groups ORDER BY id DESC').all().map((r) => summary(db, group(db, r.id))),
  },
  create_group: {
    description: 'Krijon nje fushate me disa llogari. country = filtri i lead-eve (p.sh. IT). adopt_planned=true merr edhe lead-et e planifikuara pa fushate te ketyre llogarive.',
    input: { name: str, country: str, account_ids: ids, per_account: int, emails_per_lead: int, instructions: str, followup_instructions: str, language: str, adopt_planned: { type: 'boolean' } },
    required: ['name', 'account_ids'],
    run: ({ db }, a) => tx(db, () => {
      const { lastInsertRowid } = db.prepare(`INSERT INTO groups (name,country,per_account,emails_per_lead,instructions,followup_instructions,language,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(String(a.name).trim(), a.country ? String(a.country).toUpperCase() : null, Number(a.per_account) || 400, Number(a.emails_per_lead) || 3,
        a.instructions ?? '', a.followup_instructions ?? '', a.language ?? 'it', nowIso());
      const id = Number(lastInsertRowid);
      setAccounts(db, id, a.account_ids);
      if (a.adopt_planned) for (const acc of a.account_ids) db.prepare('UPDATE planned SET group_id=? WHERE account_id=? AND group_id IS NULL').run(id, acc);
      return summary(db, group(db, id));
    }),
  },
  update_group: {
    description: 'Ndryshon emrin, shtetin, llogarite, rregullat e ndarjes ose brief-in e nje fushate. push_brief=true e dergon brief-in edhe te fushatat Explee te saj.',
    input: { group_id: int, name: str, country: str, account_ids: ids, per_account: int, emails_per_lead: int, instructions: str, followup_instructions: str, language: str, push_brief: { type: 'boolean' } },
    required: ['group_id'],
    run: async (ctx, a) => {
      const g = group(ctx.db, a.group_id);
      const fields = ['name', 'country', 'per_account', 'emails_per_lead', ...BRIEF].filter((k) => a[k] !== undefined);
      if (fields.length > 0) ctx.db.prepare(`UPDATE groups SET ${fields.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...fields.map((k) => (k === 'country' && a[k] ? String(a[k]).toUpperCase() : a[k])), g.id);
      if (Array.isArray(a.account_ids)) setAccounts(ctx.db, g.id, a.account_ids);
      const pushed = [];
      if (a.push_brief) {
        const now = group(ctx.db, g.id);
        for (const p of parts(ctx.db, g.id)) {
          const body = Object.fromEntries(BRIEF.filter((k) => now[k]).map((k) => [k, now[k]]));
          if (providerOf(ctx.db, p.account_id) !== 'explee') { pushed.push(`${p.campaign_id}: jo Explee`); continue; }
          pushed.push(await ctx.client(p.account_id).request('PATCH', `/autogtm/campaigns/${p.campaign_id}`, { body }).then(() => p.campaign_id, (e) => `${p.campaign_id}: ${e.message}`));
        }
      }
      return { ...summary(ctx.db, group(ctx.db, g.id)), pushed };
    },
  },
  delete_group: {
    description: 'Fshin fushaten e panelit (jo ato te Explee). Lead-et e planifikuara kthehen te lira.',
    input: { group_id: int }, required: ['group_id'],
    run: ({ db }, { group_id }) => tx(db, () => {
      db.prepare('DELETE FROM planned WHERE group_id=?').run(group_id);
      for (const t of ['group_accounts', 'campaign_links']) db.prepare(`DELETE FROM ${t} WHERE group_id=?`).run(group_id);
      db.prepare('UPDATE imports SET group_id=NULL WHERE group_id=?').run(group_id);
      return { deleted: db.prepare('DELETE FROM groups WHERE id=?').run(group_id).changes };
    }),
  },
  link_campaign: {
    description: 'Shton nje fushate ekzistuese te Explee si pjese te fushates se panelit (llogaria shtohet vete). unlink=true e heq.',
    input: { group_id: int, account_id: int, campaign_id: int, unlink: { type: 'boolean' } }, required: ['group_id', 'account_id', 'campaign_id'],
    run: ({ db }, a) => {
      assertExplee(db, a.account_id, 'link_campaign');
      if (a.unlink) {
        db.prepare('DELETE FROM campaign_links WHERE group_id=? AND account_id=? AND campaign_id=?').run(a.group_id, a.account_id, a.campaign_id);
        db.prepare('UPDATE imports SET group_id=NULL WHERE group_id=? AND account_id=? AND campaign_id=?').run(a.group_id, a.account_id, a.campaign_id);
      } else {
        db.prepare('INSERT INTO campaign_links (account_id, campaign_id, group_id) VALUES (?,?,?) ON CONFLICT DO UPDATE SET group_id=excluded.group_id').run(a.account_id, a.campaign_id, a.group_id);
        db.prepare('INSERT INTO group_accounts (group_id, account_id) VALUES (?,?) ON CONFLICT DO NOTHING').run(a.group_id, a.account_id);
      }
      return summary(db, group(db, a.group_id));
    },
  },
  group_assign: {
    description: 'Ndan lead-et e lira (te shtetit te fushates) midis llogarive te saj: deri ne per_account secila, aq sa paguan balanca. apply=false = vetem plani.',
    input: { group_id: int, apply: { type: 'boolean' } }, required: ['group_id'],
    run: (ctx, { group_id, apply }) => {
      const g = group(ctx.db, group_id);
      if (g.account_ids.length === 0) throw new Error('Fushata s\'ka llogari');
      const before = new Set(ctx.db.prepare('SELECT email FROM planned').all().map((r) => r.email));
      const out = ASSIGN_TOOLS.auto_assign.run(ctx, { country: g.country, per_account: g.per_account, emails_per_lead: g.emails_per_lead, account_ids: g.account_ids, apply, group_id });
      if (apply) {
        const tag = ctx.db.prepare('UPDATE planned SET group_id=? WHERE email=?');
        for (const r of ctx.db.prepare('SELECT email FROM planned WHERE group_id IS NULL').all()) if (!before.has(r.email)) tag.run(g.id, r.email);
      }
      return out;
    },
  },
  group_launch: {
    description: 'Per cdo llogari te fushates me lead-e te planifikuara: krijon pjesen e saj ne Explee (e NDALUR), me brief-in e fushates. projects = {account_id: project_id} kur llogaria ka disa projekte.',
    input: { group_id: int, account_ids: ids, projects: { type: 'object' } }, required: ['group_id'],
    run: (ctx, { group_id, account_ids, projects }) => {
      const g = group(ctx.db, group_id);
      const out = [];
      for (const accountId of g.account_ids.filter((a) => !account_ids?.length || account_ids.includes(a))) {
        const emails = ctx.db.prepare('SELECT email FROM planned WHERE account_id=? AND group_id=?').all(accountId, g.id).map((r) => r.email);
        if (emails.length === 0) continue;
        const projs = ctx.db.prepare('SELECT id FROM projects WHERE account_id=?').all(accountId).map((r) => r.id);
        const projectId = Number(projects?.[accountId]) || (projs.length === 1 ? projs[0] : null);
        const acc = ctx.db.prepare('SELECT name FROM accounts WHERE id=?').get(accountId).name;
        if (!projectId) { out.push({ account_id: accountId, account: acc, error: `Zgjidh projektin (ka ${projs.length})` }); continue; }
        try {
          const imp = createImport(ctx.db, { account_id: accountId, project_id: projectId, name: `${g.name} · ${acc}`.slice(0, 80), emails,
            instructions: g.instructions, followup_instructions: g.followup_instructions, language: g.language });
          ctx.db.prepare('UPDATE imports SET group_id=? WHERE id=?').run(g.id, imp.import_id);
          ctx.startImport(imp.import_id, accountId);
          out.push({ account_id: accountId, account: acc, import_id: imp.import_id, leads: imp.leads });
        } catch (error) {
          out.push({ account_id: accountId, account: acc, error: error.message });
        }
      }
      if (out.length === 0) throw new Error('Asnje llogari e fushates s\'ka lead-e te planifikuara (bej "Ndaj lead-et")');
      return out;
    },
  },
  group_action: {
    description: 'start | stop per te gjitha pjeset (fushatat Explee) te fushates, ose vetem per account_ids.',
    input: { group_id: int, action: { type: 'string', enum: ['start', 'stop'] }, account_ids: ids }, required: ['group_id', 'action'],
    run: async (ctx, { group_id, action, account_ids }) => {
      const out = [];
      for (const p of parts(ctx.db, group_id).filter((x) => !account_ids?.length || account_ids.includes(x.account_id))) {
        out.push(await ctx.client(p.account_id).post(`/autogtm/campaigns/${p.campaign_id}/${action}`)
          .then(() => ({ campaign_id: p.campaign_id, ok: true }), (e) => ({ campaign_id: p.campaign_id, error: e.message })));
      }
      for (const a of new Set(out.map((_, i) => parts(ctx.db, group_id)[i]?.account_id).filter(Boolean))) await ctx.syncOne(a).catch(() => null);
      return out;
    },
  },
  group_details: {
    description: 'Gjithcka per nje fushate te panelit: shuma, pjesa e cdo llogarie, brief-i, dhe te gjitha lead-et e saj (Explee + te dhenat tona) me llogarine qe i dergon.',
    input: { group_id: int }, required: ['group_id'],
    run: async (ctx, { group_id }) => {
      const g = group(ctx.db, group_id);
      const details = await Promise.all(parts(ctx.db, g.id).map((p) => DETAIL_TOOLS.campaign_details.run(ctx, p)
        .then((d) => ({ ...p, d }), (e) => ({ ...p, d: { error: e.message, leads: [] } }))));
      const accName = new Map(ctx.db.prepare('SELECT id, name FROM accounts').all().map((a) => [a.id, a.name]));
      const leads = details.flatMap(({ account_id, campaign_id, d }) => (d.leads ?? []).map((l) => ({ ...l, account_id, account: accName.get(account_id), campaign_id })));
      const plannedRows = leadStates(ctx.db).filter((l) => l.state === 'planned');
      const plannedSet = new Set(ctx.db.prepare('SELECT email FROM planned WHERE group_id=?').all(g.id).map((r) => r.email));
      for (const l of plannedRows.filter((x) => plannedSet.has(x.email))) {
        leads.push({ email: l.email, name: l.company_name || l.last_name, status: 'planifikuar', sent_count: 0, reply_count: 0, account_id: l.account_id,
          account: accName.get(l.account_id), ours: { country: l.country, ...l.extra }, explee: null });
      }
      return { ...summary(ctx.db, g), parts: details.map(({ account_id, campaign_id, d }) => ({ account_id, campaign_id, definition: d.definition, performance: d.performance, status: d.status, error: d.error })), leads };
    },
  },
};
