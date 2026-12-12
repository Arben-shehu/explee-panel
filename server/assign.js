/**
 * Planning which account mails which lead, before anything reaches Explee.
 * A lead is in exactly one state: free -> planned (for one account) -> imported -> contacted.
 * Nothing here ever makes a lead mailable twice: every step checks the later states.
 */
import { nowIso, tx } from './db.js';
import { createImport, leadsByEmail, matchedContacts } from './imports.js';

const J = (v) => (v ? JSON.parse(v) : null);
const int = { type: 'integer' };
const str = { type: 'string' };

/** State of any email (in a CSV or not): contacted > imported > planned > csv (free) > new. */
export function stateLookup(db) {
  const contacted = new Set(matchedContacts(db).map((c) => c.our_email).filter(Boolean));
  const imported = new Set(db.prepare('SELECT email FROM assigned_emails').all().map((r) => r.email));
  const planned = new Set(db.prepare('SELECT email FROM planned').all().map((r) => r.email));
  const held = new Set(db.prepare('SELECT email FROM held').all().map((r) => r.email));
  const known = leadsByEmail(db);
  return (e) => (contacted.has(e) ? 'contacted' : imported.has(e) ? 'imported' : planned.has(e) ? 'planned' : held.has(e) ? 'held' : known.has(e) ? 'free' : 'new');
}

/** Every unique lead in our CSVs with its state and the account that holds it. */
export function leadStates(db) {
  const contacted = new Map(matchedContacts(db).filter((c) => c.our_email).map((c) => [c.our_email, c.account_id]));
  const imported = new Map(db.prepare('SELECT a.email, i.account_id, i.id FROM assigned_emails a JOIN imports i ON i.id=a.import_id').all().map((r) => [r.email, r]));
  const planned = new Map(db.prepare('SELECT email, account_id FROM planned').all().map((r) => [r.email, r.account_id]));
  const held = new Set(db.prepare('SELECT email FROM held').all().map((r) => r.email));
  return [...leadsByEmail(db).values()].map((l) => {
    const state = contacted.has(l.email) ? 'contacted' : imported.has(l.email) ? 'imported' : planned.has(l.email) ? 'planned' : held.has(l.email) ? 'held' : 'free';
    const account_id = contacted.get(l.email) ?? imported.get(l.email)?.account_id ?? planned.get(l.email) ?? null;
    return { ...l, state, account_id };
  });
}

const matches = (args) => (l) => (!args.csv_id || l.csv_id === Number(args.csv_id)) && (!args.country || l.country === String(args.country).toUpperCase());

/** How many leads one account can still pay for, from its last synced billing. */
function capacity(account, emailsPerLead) {
  const b = J(account.billing);
  if (!b || !(b.email_price_usd > 0)) return null;
  return Math.max(0, Math.floor(Number(b.balance_usd ?? 0) / (b.email_price_usd * emailsPerLead)));
}

function counts(rows, key) {
  const out = {};
  for (const r of rows) out[r[key] || '?'] = (out[r[key] || '?'] ?? 0) + 1;
  return out;
}

export const ASSIGN_TOOLS = {
  lead_pool: {
    description: 'Gjendja e te gjitha lead-eve (te gjitha CSV-te, pa dublikata): te lira, te planifikuara, te importuara, te kontaktuara, sipas shtetit dhe llogarise.',
    input: { csv_id: int, country: str },
    run: ({ db }, args) => {
      const rows = leadStates(db).filter(matches(args));
      const byState = counts(rows, 'state');
      const byCountry = {};
      for (const r of rows) {
        const c = (byCountry[r.country || '?'] ??= { total: 0 });
        c.total += 1;
        c[r.state] = (c[r.state] ?? 0) + 1;
      }
      const names = new Map(db.prepare('SELECT id, name FROM accounts').all().map((a) => [a.id, a.name]));
      const byAccount = {};
      for (const r of rows.filter((x) => x.account_id !== null)) {
        const a = (byAccount[r.account_id] ??= { account_id: r.account_id, account: names.get(r.account_id) ?? `#${r.account_id}`, planned: 0, imported: 0, contacted: 0 });
        a[r.state] += 1;
      }
      return { total: rows.length, free: 0, held: 0, planned: 0, imported: 0, contacted: 0, ...byState, by_country: byCountry, by_account: Object.values(byAccount) };
    },
  },
  auto_assign: {
    description: 'Ndan lead-et e lira midis llogarive: secila merr deri ne per_account (400), por jo me shume se sa paguan balanca e saj (balance / (cmimi_email * emails_per_lead)). apply=false jep vetem planin.',
    input: { country: str, csv_id: int, per_account: int, emails_per_lead: int, account_ids: { type: 'array', items: int }, apply: { type: 'boolean' } },
    run: ({ db }, args) => {
      const perAccount = Number(args.per_account) || 400;
      const emailsPerLead = Number(args.emails_per_lead) || 3;
      const free = leadStates(db).filter((l) => l.state === 'free' && matches(args)(l));
      const accounts = db.prepare('SELECT * FROM accounts ORDER BY id').all().filter((a) => (a.provider ?? 'explee') === 'explee' && (!args.account_ids?.length || args.account_ids.includes(a.id)));
      const plannedNow = new Map(db.prepare('SELECT account_id, COUNT(*) n FROM planned GROUP BY account_id').all().map((r) => [r.account_id, r.n]));
      // Leads already in Explee but not mailed yet will spend this balance too.
      const waiting = new Map();
      for (const l of leadStates(db)) if (l.state === 'imported') waiting.set(l.account_id, (waiting.get(l.account_id) ?? 0) + 1);
      let next = 0;
      const plan = accounts.map((a) => {
        const already = plannedNow.get(a.id) ?? 0;
        // Planned leads and leads waiting in Explee are not paid yet, so they use up the balance too.
        const cap = capacity(a, emailsPerLead) === null ? null : Math.max(0, capacity(a, emailsPerLead) - already - (waiting.get(a.id) ?? 0));
        const room = Math.max(0, perAccount - already);
        const take = Math.min(room, cap ?? room, free.length - next);
        const emails = free.slice(next, next + take).map((l) => l.email);
        next += take;
        const b = J(a.billing);
        return { account_id: a.id, account: a.name, balance_usd: b?.balance_usd ?? null, can_pay_for: cap, waiting_in_explee: waiting.get(a.id) ?? 0, already_planned: already, take, emails };
      });
      if (args.apply) {
        tx(db, () => {
          const ins = db.prepare('INSERT INTO planned (email, account_id, created_at) VALUES (?,?,?)');
          for (const p of plan) for (const e of p.emails) ins.run(e, p.account_id, nowIso());
        });
      }
      return { applied: Boolean(args.apply), free_before: free.length, free_after: free.length - next, plan: plan.map(({ emails, ...p }) => ({ ...p, sample: emails.slice(0, 3) })) };
    },
  },
  assign_leads: {
    description: 'Planifikon me dore lead-e te lira per nje llogari: emails, ose count nga csv_id/country.',
    input: { account_id: int, emails: { type: 'array', items: str }, csv_id: int, country: str, count: int }, required: ['account_id'],
    run: ({ db }, args) => {
      const wanted = args.emails ? new Set(args.emails.map((e) => String(e).toLowerCase())) : null;
      let free = leadStates(db).filter((l) => l.state === 'free' && matches(args)(l) && (wanted === null || wanted.has(l.email)));
      if (args.count) free = free.slice(0, Number(args.count));
      tx(db, () => {
        const ins = db.prepare('INSERT INTO planned (email, account_id, created_at) VALUES (?,?,?)');
        for (const l of free) ins.run(l.email, args.account_id, nowIso());
      });
      return { planned: free.length };
    },
  },
  unassign: {
    description: 'Heq planin (jo importet): per nje llogari, per disa email, ose te gjithe.',
    input: { account_id: int, emails: { type: 'array', items: str } },
    run: ({ db }, args) => {
      if (args.emails) return { removed: args.emails.reduce((n, e) => n + db.prepare('DELETE FROM planned WHERE email=?').run(String(e).toLowerCase()).changes, 0) };
      return { removed: args.account_id ? db.prepare('DELETE FROM planned WHERE account_id=?').run(args.account_id).changes : db.prepare('DELETE FROM planned').run().changes };
    },
  },
  import_planned: {
    description: 'Lead-et e planifikuara te nje llogarie -> fushate e RE e NDALUR ne Explee (limit = sa prej tyre).',
    input: { account_id: int, project_id: int, name: str, limit: int, instructions: str, followup_instructions: str, language: str },
    required: ['account_id', 'project_id', 'name'],
    run: (ctx, args) => {
      const emails = ctx.db.prepare('SELECT email FROM planned WHERE account_id=? ORDER BY created_at, email LIMIT ?').all(args.account_id, Number(args.limit) || 30000).map((r) => r.email);
      if (emails.length === 0) throw new Error('Kjo llogari s\'ka lead-e te planifikuara');
      const out = createImport(ctx.db, { ...args, emails });
      ctx.startImport(out.import_id, args.account_id);
      return { ...out, status: 'queued' };
    },
  },
  hold_leads: {
    description: 'Mban jashte cdo plani/importi disa lead-e (emails, ose te gjithe nje csv_id), me nje arsye. release=true i liron.',
    input: { emails: { type: 'array', items: str }, csv_id: int, reason: str, release: { type: 'boolean' } },
    run: ({ db }, args) => {
      const emails = args.emails ? args.emails.map((e) => String(e).toLowerCase())
        : [...leadsByEmail(db).values()].filter((l) => l.csv_id === Number(args.csv_id)).map((l) => l.email);
      if (args.release) return { released: emails.reduce((n, e) => n + db.prepare('DELETE FROM held WHERE email=?').run(e).changes, 0) };
      return tx(db, () => {
        const ins = db.prepare('INSERT INTO held (email, reason, created_at) VALUES (?,?,?) ON CONFLICT DO UPDATE SET reason=excluded.reason');
        const unplan = db.prepare('DELETE FROM planned WHERE email=?');
        for (const e of emails) { ins.run(e, args.reason ?? null, nowIso()); unplan.run(e); }
        return { held: emails.length };
      });
    },
  },
  register_campaign_leads: {
    description: 'Shenon qe keto lead-e jane tashme ne nje fushate ekzistuese te Explee (e krijuar jashte panelit), qe te mos dergohen me.',
    input: { account_id: int, campaign_id: int, emails: { type: 'array', items: str }, csv_id: int }, required: ['account_id', 'campaign_id'],
    run: ({ db }, args) => {
      const camp = db.prepare('SELECT project_id, name FROM campaigns WHERE account_id=? AND id=?').get(args.account_id, args.campaign_id);
      if (!camp) throw new Error('Fushata nuk njihet (bej sync)');
      const map = leadsByEmail(db);
      const src = args.emails ? args.emails.map((e) => String(e).toLowerCase()) : [...map.values()].filter((l) => l.csv_id === Number(args.csv_id)).map((l) => l.email);
      const taken = db.prepare('SELECT 1 FROM assigned_emails WHERE email=?');
      const leads = src.filter((e) => !taken.get(e)).map((e) => map.get(e) ?? { email: e });
      return tx(db, () => {
        const { lastInsertRowid: id } = db.prepare(`INSERT INTO imports (csv_id,account_id,project_id,name,leads,options,status,campaign_id,created_at)
          VALUES (?,?,?,?,?,'{}','external',?,?)`).run(args.csv_id ?? null, args.account_id, camp.project_id, camp.name, JSON.stringify(leads), args.campaign_id, nowIso());
        const reserve = db.prepare('INSERT INTO assigned_emails (email, import_id) VALUES (?,?)');
        const unplan = db.prepare('DELETE FROM planned WHERE email=?');
        const unhold = db.prepare('DELETE FROM held WHERE email=?');
        for (const l of leads) { reserve.run(l.email, id); unplan.run(l.email); unhold.run(l.email); }
        return { import_id: Number(id), registered: leads.length, already_registered: src.length - leads.length };
      });
    },
  },
  account_overview: {
    description: 'Per cdo llogari: balanca, shpenzimi, te derguarat, pergjigjet, hot, lead-et e planifikuara/importuara/kontaktuara.',
    input: {},
    run: ({ db }) => db.prepare('SELECT * FROM accounts ORDER BY id').all().map((a) => {
      const camps = db.prepare('SELECT analytics, status FROM campaigns WHERE account_id=?').all(a.id);
      const sum = (k) => camps.reduce((t, c) => t + (Number(J(c.analytics)?.[k]) || 0), 0);
      const one = (sql) => db.prepare(sql).get(a.id).n;
      const b = J(a.billing) ?? {};
      return {
        account_id: a.id, account: a.name, last_sync_at: a.last_sync_at, last_sync_error: a.last_sync_error,
        balance_usd: b.balance_usd ?? null, spent_today_usd: b.spent_today_usd ?? null, daily_budget_usd: b.daily_budget_usd ?? null,
        email_price_usd: b.email_price_usd ?? null, send_status: b.send_status ?? null, plan: b.plan?.name ?? null,
        campaigns: camps.filter((c) => c.status !== 'archived').length, emails_sent: sum('emails_sent'), replies: sum('total_replies'),
        hot_leads: sum('hot_leads'), spend_usd: sum('spend_usd'), pending_verification: sum('leads_pool_pending'),
        contacted: one('SELECT COUNT(*) n FROM contacts WHERE account_id=?'),
        replied: one('SELECT COUNT(*) n FROM contacts WHERE account_id=? AND reply_count > 0'),
        imported: one('SELECT COUNT(*) n FROM assigned_emails a JOIN imports i ON i.id=a.import_id WHERE i.account_id=?'),
        planned: one('SELECT COUNT(*) n FROM planned WHERE account_id=?'),
      };
    }),
  },
};
