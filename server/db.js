/**
 * SQLite (built into Node 24, no native dependency). One file under data/, mode 0600:
 * it holds the encrypted API keys and the leads, so nobody else on the box reads it.
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key_enc TEXT NOT NULL, key_last4 TEXT NOT NULL,
  org_name TEXT, created_at TEXT NOT NULL, last_sync_at TEXT, last_sync_error TEXT,
  hot_since TEXT, erased_cursor TEXT);
CREATE TABLE IF NOT EXISTS projects (
  account_id INTEGER NOT NULL, id INTEGER NOT NULL, domain TEXT, raw TEXT, PRIMARY KEY (account_id, id));
CREATE TABLE IF NOT EXISTS campaigns (
  account_id INTEGER NOT NULL, id INTEGER NOT NULL, project_id INTEGER, name TEXT, status TEXT,
  raw TEXT, analytics TEXT, live_status TEXT, updated_at TEXT, PRIMARY KEY (account_id, id));
CREATE TABLE IF NOT EXISTS contacts (
  account_id INTEGER NOT NULL, campaign_id INTEGER NOT NULL, person_id TEXT NOT NULL, email TEXT, name TEXT,
  latest_subject TEXT, latest_intent TEXT, sent_count INTEGER, reply_count INTEGER, latest_sent_at TEXT,
  latest_reply_at TEXT, needs_reply INTEGER, lead_status TEXT, PRIMARY KEY (account_id, campaign_id, person_id));
CREATE TABLE IF NOT EXISTS hot_leads (
  account_id INTEGER NOT NULL, person_id TEXT NOT NULL, campaign_id INTEGER, became_hot_at TEXT, replied_at TEXT,
  name TEXT, email TEXT, job_title TEXT, company_name TEXT, company_domain TEXT, phone TEXT, why_hot TEXT,
  note TEXT, raw TEXT, PRIMARY KEY (account_id, person_id));
CREATE TABLE IF NOT EXISTS csv_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, uploaded_at TEXT NOT NULL, rows TEXT NOT NULL,
  skipped TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, csv_id INTEGER, account_id INTEGER NOT NULL, project_id INTEGER NOT NULL,
  name TEXT NOT NULL, leads TEXT NOT NULL, options TEXT, status TEXT NOT NULL, task_id TEXT, campaign_id INTEGER,
  result TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT);
-- An email goes to one import only, across all accounts: two campaigns never mail the same lido.
CREATE TABLE IF NOT EXISTS assigned_emails (email TEXT PRIMARY KEY, import_id INTEGER NOT NULL);
-- A plan, not yet in Explee: which account will mail this lead. Turned into an import per account.
CREATE TABLE IF NOT EXISTS planned (email TEXT PRIMARY KEY, account_id INTEGER NOT NULL, created_at TEXT NOT NULL);
-- A panel campaign: one campaign run through several Explee accounts (see groups.js).
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, country TEXT, per_account INTEGER NOT NULL DEFAULT 400,
  emails_per_lead INTEGER NOT NULL DEFAULT 3, instructions TEXT, followup_instructions TEXT, language TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS group_accounts (group_id INTEGER NOT NULL, account_id INTEGER NOT NULL, PRIMARY KEY (group_id, account_id));
CREATE TABLE IF NOT EXISTS campaign_links (account_id INTEGER NOT NULL, campaign_id INTEGER NOT NULL, group_id INTEGER NOT NULL, PRIMARY KEY (account_id, campaign_id));
-- Our own status per lead (any lead, replied or not); key = our email, else 'person:<id>'.
CREATE TABLE IF NOT EXISTS lead_status (
  lead_key TEXT PRIMARY KEY, email TEXT, account_id INTEGER, campaign_id INTEGER, person_id TEXT,
  status TEXT, note TEXT, explee_synced TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
-- Held out of every plan/import (e.g. already in an Explee campaign whose account is not in the panel yet).
CREATE TABLE IF NOT EXISTS held (email TEXT PRIMARY KEY, reason TEXT, created_at TEXT NOT NULL);
`;

/** Columns added after the first deploy; ALTER only when missing. */
const COLUMNS = {
  accounts: ['billing TEXT', "provider TEXT NOT NULL DEFAULT 'explee'"],
  planned: ['group_id INTEGER'],
  imports: ['group_id INTEGER'],
  contacts: ['company_name TEXT', 'company_domain TEXT', 'job_title TEXT', 'phone TEXT', 'country TEXT', 'lead_checked_at TEXT', 'email_masked TEXT'],
};

function migrate(db) {
  for (const [table, cols] of Object.entries(COLUMNS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const def of cols) if (!have.has(def.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
  }
}

export function openDb(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const file = path.join(dataDir, 'panel.db');
  const fresh = !existsSync(file);
  const db = new DatabaseSync(file);
  if (fresh) chmodSync(file, 0o600);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

export const nowIso = () => new Date().toISOString();

/** Runs fn inside one transaction. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
