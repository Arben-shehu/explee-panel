/**
 * Pulls one Explee account into the local DB: projects, campaigns (+ live status and
 * analytics), every contacted person per project, hot leads, and GDPR erasures.
 */
import { nowIso, tx } from './db.js';

const PAGE = 200;

async function paged(fetchPage, key) {
  const out = [];
  for (let offset = 0; offset !== null && offset !== undefined;) {
    const page = await fetchPage(offset);
    const items = page[key] ?? [];
    out.push(...items);
    offset = page.has_more ? (page.next_offset ?? offset + items.length) : null;
  }
  return out;
}

function saveProjectsAndCampaigns(db, accountId, projects, campaigns) {
  tx(db, () => {
    const up = db.prepare('INSERT INTO projects (account_id,id,domain,raw) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET domain=excluded.domain, raw=excluded.raw');
    for (const p of projects) up.run(accountId, p.id, p.domain ?? null, JSON.stringify(p));
    const uc = db.prepare(`INSERT INTO campaigns (account_id,id,project_id,name,status,raw,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT DO UPDATE SET project_id=excluded.project_id, name=excluded.name, status=excluded.status, raw=excluded.raw, updated_at=excluded.updated_at`);
    for (const c of campaigns) uc.run(accountId, c.id, c.project_id ?? null, c.name ?? null, c.status ?? null, JSON.stringify(c), nowIso());
  });
}

async function syncCampaignDetails(db, client, accountId, campaigns, errors) {
  const set = db.prepare('UPDATE campaigns SET analytics=?, live_status=? WHERE account_id=? AND id=?');
  for (const c of campaigns.filter((x) => x.status !== 'archived')) {
    try {
      const [analytics, status] = await Promise.all([client.get(`/autogtm/campaigns/${c.id}/analytics`), client.get(`/autogtm/campaigns/${c.id}/status`)]);
      set.run(JSON.stringify(analytics), JSON.stringify(status), accountId, c.id);
    } catch (error) {
      errors.push(`campaign ${c.id}: ${error.message}`);
    }
  }
}

// shortcut: re-reads every conversation of the project each sync; switch to inbox/changes with a cursor past ~5k contacts.
async function syncInbox(db, client, accountId, projectId) {
  const contacts = await paged((offset) => client.get(`/autogtm/projects/${projectId}/inbox`, { limit: PAGE, offset }), 'contacts');
  const up = db.prepare(`INSERT INTO contacts (account_id,campaign_id,person_id,email,name,latest_subject,latest_intent,sent_count,reply_count,latest_sent_at,latest_reply_at,needs_reply,lead_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET email=excluded.email, name=excluded.name, latest_subject=excluded.latest_subject,
    latest_intent=excluded.latest_intent, sent_count=excluded.sent_count, reply_count=excluded.reply_count, latest_sent_at=excluded.latest_sent_at,
    latest_reply_at=excluded.latest_reply_at, needs_reply=excluded.needs_reply, lead_status=excluded.lead_status`);
  tx(db, () => {
    for (const c of contacts.filter((x) => !x.erased)) {
      const v = (k) => c[k] ?? null; // node:sqlite refuses undefined
      up.run(accountId, c.campaign_id, c.person_id, v('email'), v('name'), v('latest_subject'), v('latest_intent'), c.sent_count ?? 0, c.reply_count ?? 0,
        v('latest_sent_at'), v('latest_reply_at'), c.needs_reply ? 1 : 0, v('lead_status'));
    }
  });
  return contacts.length;
}

const ENRICH_PER_SYNC = 150;

/** Explee's lead card (name, company, phone…) for contacts not looked at yet, a few per sync. */
async function enrichContacts(db, client, accountId) {
  const todo = db.prepare('SELECT campaign_id, person_id FROM contacts WHERE account_id=? AND lead_checked_at IS NULL LIMIT ?').all(accountId, ENRICH_PER_SYNC);
  // Explee masks the address (d****@gmail.com) until the lead replies; the mask helps match it to our CSV.
  const set = db.prepare(`UPDATE contacts SET name=COALESCE(NULLIF(name,''), ?), company_name=?, company_domain=?, job_title=?, phone=?, country=?, lead_checked_at=?, email_masked=?
    WHERE account_id=? AND campaign_id=? AND person_id=?`);
  for (const c of todo) {
    const t = await client.get(`/autogtm/campaigns/${c.campaign_id}/inbox/${encodeURIComponent(c.person_id)}`).catch(() => null);
    const l = t?.lead ?? {};
    set.run(l.name ?? null, l.company_name ?? null, l.company_domain ?? null, l.job_title ?? null, l.phone ?? null, l.country ?? null, nowIso(),
      l.email ?? null, accountId, c.campaign_id, c.person_id);
  }
  return todo.length;
}

/** Upserts hot leads; returns the newest became_hot_at (the next `since`). */
export function mergeHotLeads(db, accountId, leads) {
  const up = db.prepare(`INSERT INTO hot_leads (account_id,person_id,campaign_id,became_hot_at,replied_at,name,email,job_title,company_name,company_domain,phone,why_hot,note,raw)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET campaign_id=excluded.campaign_id, became_hot_at=excluded.became_hot_at,
    replied_at=excluded.replied_at, name=excluded.name, email=excluded.email, job_title=excluded.job_title, company_name=excluded.company_name,
    company_domain=excluded.company_domain, phone=excluded.phone, why_hot=excluded.why_hot, note=excluded.note, raw=excluded.raw`);
  let newest = null;
  const erased = [];
  tx(db, () => {
    for (const l of leads) {
      if (newest === null || l.became_hot_at > newest) newest = l.became_hot_at;
      if (l.erased) { erased.push(l.person_id); continue; }
      up.run(accountId, l.person_id, l.campaign_id ?? null, l.became_hot_at, l.replied_at ?? null, l.name ?? null, l.email ?? null, l.job_title ?? null,
        l.company_name ?? null, l.company_domain ?? null, l.phone ?? null, l.why_hot ?? null, l.note ?? null, JSON.stringify(l));
    }
  });
  return { newest, erased };
}

/** GDPR: removes the person everywhere we keep them, including the CSVs and import payloads. */
export function eraseLeads(db, accountId, personIds) {
  if (personIds.length === 0) return 0;
  return tx(db, () => {
    const emails = new Set();
    for (const id of personIds) {
      for (const t of ['contacts', 'hot_leads']) {
        for (const r of db.prepare(`SELECT email FROM ${t} WHERE account_id=? AND person_id=?`).all(accountId, id)) if (r.email) emails.add(r.email.toLowerCase());
        db.prepare(`DELETE FROM ${t} WHERE account_id=? AND person_id=?`).run(accountId, id);
      }
    }
    scrubLeads(db, emails, new Set(personIds));
    return personIds.length;
  });
}

// Also matches on person_id: a lead imported but never mailed is in no contacts/hot_leads row.
function scrubLeads(db, emails, personIds) {
  const gone = (l) => emails.has(String(l.email).toLowerCase()) || personIds.has(l.person_id);
  for (const r of db.prepare('SELECT id, leads AS v FROM imports').all()) {
    for (const l of JSON.parse(r.v)) if (gone(l)) emails.add(String(l.email).toLowerCase());
  }
  for (const [table, col] of [['csv_files', 'rows'], ['csv_files', 'skipped'], ['imports', 'leads']]) {
    for (const r of db.prepare(`SELECT id, ${col} AS v FROM ${table}`).all()) {
      const rows = JSON.parse(r.v);
      const kept = rows.filter((l) => !gone(l));
      if (kept.length !== rows.length) db.prepare(`UPDATE ${table} SET ${col}=? WHERE id=?`).run(JSON.stringify(kept), r.id);
    }
  }
  const del = db.prepare('DELETE FROM assigned_emails WHERE email=?');
  for (const e of emails) del.run(e);
}

async function syncHotAndErased(db, client, account) {
  const leads = await paged((offset) => client.get('/autogtm/hot-leads', { source: 'agent', since: account.hot_since, limit: PAGE, offset }), 'leads');
  const { newest, erased } = mergeHotLeads(db, account.id, leads);
  let cursor = account.erased_cursor;
  for (;;) {
    const page = await client.get('/autogtm/erased-leads', { cursor, limit: PAGE });
    erased.push(...(page.data ?? []).map((i) => i.lead_id));
    cursor = page.next_cursor ?? cursor;
    if (!page.has_more) break;
  }
  eraseLeads(db, account.id, erased);
  const since = [account.hot_since, newest].filter(Boolean).sort().at(-1) ?? null;
  db.prepare('UPDATE accounts SET hot_since=?, erased_cursor=? WHERE id=?').run(since, cursor, account.id);
  return { hot: leads.length, erased: erased.length };
}

export async function syncAccount(db, account, client) {
  const errors = [];
  const summary = {};
  try {
    const { projects } = await client.get('/autogtm/projects');
    const { campaigns } = await client.get('/autogtm/campaigns', { include_archived: true });
    saveProjectsAndCampaigns(db, account.id, projects, campaigns);
    await syncCampaignDetails(db, client, account.id, campaigns, errors);
    summary.contacts = 0;
    for (const p of projects) summary.contacts += await syncInbox(db, client, account.id, p.id);
    summary.enriched = await enrichContacts(db, client, account.id);
    const billing = await client.get('/autogtm/billing').catch(() => null);
    if (billing) db.prepare('UPDATE accounts SET billing=? WHERE id=?').run(JSON.stringify(billing), account.id);
    Object.assign(summary, await syncHotAndErased(db, client, account), { projects: projects.length, campaigns: campaigns.length });
  } catch (error) {
    errors.push(error.message);
  }
  db.prepare('UPDATE accounts SET last_sync_at=?, last_sync_error=? WHERE id=?').run(nowIso(), errors.length > 0 ? errors.join(' | ').slice(0, 2000) : null, account.id);
  return { ...summary, errors };
}
