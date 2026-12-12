/** One campaign, everything: Explee's live definition and numbers, plus our own lead data. */
import { leadsByEmail, matchedContacts } from './imports.js';
import { effectiveStatus, leadKey, statusMap } from './status.js';
import { assertExplee } from './providers.js';

const J = (v) => (v ? JSON.parse(v) : null);
const int = { type: 'integer' };

/** Our lead (CSV row + extra columns) merged with what Explee knows of the contact. */
function mergedLeads(db, accountId, campaignId) {
  const ours = leadsByEmail(db);
  const contacts = matchedContacts(db, ours).filter((c) => c.account_id === accountId && c.campaign_id === campaignId);
  const imported = db.prepare('SELECT leads FROM imports WHERE account_id=? AND campaign_id=?').all(accountId, campaignId).flatMap((r) => J(r.leads));
  const byEmail = new Map();
  for (const l of imported) byEmail.set(l.email, { email: l.email, ours: ours.get(l.email) ?? l, contact: null });
  for (const c of contacts) {
    const key = c.our_email;
    byEmail.set(key || c.person_id, { email: key || c.email_masked || c.email, ours: (key && (ours.get(key) ?? byEmail.get(key)?.ours)) || null, contact: c });
  }
  const statuses = statusMap(db);
  return [...byEmail.values()].map(({ email, ours: o, contact: c }) => ({
    email, crm_status: effectiveStatus(statuses.get(leadKey(c?.our_email ?? (c ? null : email), c?.person_id)), c?.lead_status),
    note: statuses.get(leadKey(c?.our_email ?? (c ? null : email), c?.person_id))?.note ?? null, campaign_id: campaignId,
    name: c?.name || o?.company_name || o?.last_name || c?.company_name || '',
    status: !c ? 'ne pritje' : c.reply_count > 0 ? (c.needs_reply ? 'pret pergjigjen tone' : 'u pergjigj') : 'derguar',
    sent_count: c?.sent_count ?? 0, reply_count: c?.reply_count ?? 0, intent: c?.latest_intent ?? null,
    latest_at: c?.latest_reply_at ?? c?.latest_sent_at ?? null, person_id: c?.person_id ?? null,
    explee: c ? { company_name: c.company_name, company_domain: c.company_domain, job_title: c.job_title, phone: c.phone, country: c.country } : null,
    ours: o ? { company_name: o.company_name, company_domain: o.company_domain, country: o.country, ...o.extra } : null,
  }));
}

export const DETAIL_TOOLS = {
  campaign_details: {
    description: 'Gjithcka per nje fushate: perkufizimi dhe brief-i nga Explee, statusi, analitika, performanca per hap, lead-et (te dhenat e Explee + tonat: telefon, website, qyteti...). preview=true shton email-et shembull (disa sekonda).',
    input: { account_id: int, campaign_id: int, preview: { type: 'boolean' } }, required: ['account_id', 'campaign_id'],
    run: async (ctx, { account_id, campaign_id, preview }) => {
      assertExplee(ctx.db, account_id, 'campaign_details');
      const client = ctx.client(account_id);
      const live = (p) => client.get(p).catch((e) => ({ error: e.message }));
      const base = `/autogtm/campaigns/${campaign_id}`;
      const [definition, status, analytics, performance, collected, copy] = await Promise.all([
        live(base), live(`${base}/status`), live(`${base}/analytics`), live(`${base}/emails/performance`),
        live(`${base}/collected-leads`), preview ? live(`${base}/my-copy/preview`) : Promise.resolve(null),
      ]);
      const local = ctx.db.prepare('SELECT c.*, a.name AS account FROM campaigns c JOIN accounts a ON a.id=c.account_id WHERE c.account_id=? AND c.id=?').get(account_id, campaign_id);
      const imports = ctx.db.prepare('SELECT id, name, status, created_at, json_array_length(leads) AS leads, result, csv_id FROM imports WHERE account_id=? AND campaign_id=?')
        .all(account_id, campaign_id).map((r) => ({ ...r, result: J(r.result) }));
      return { account: local?.account, definition, status, analytics, performance, collected_leads: collected?.data ?? collected, preview: copy, imports, leads: mergedLeads(ctx.db, account_id, campaign_id) };
    },
  },
};
