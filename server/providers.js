/** Cili ofrues ka cdo llogari. Explee mbetet rruga e vjeter; Krabat, distribute.you dhe ColdRig jane te hollat. */
import { createClient as expleeClient } from './explee.js';
import { syncAccount as expleeSync } from './sync.js';
import * as krabat from './krabat.js';
import * as distribute from './distribute.js';
import * as coldrig from './coldrig.js';
import * as replyio from './replyio.js';

export const PROVIDERS = ['explee', 'krabat', 'distribute', 'coldrig', 'replyio'];
const OTHER = { krabat, distribute, coldrig, replyio };

export const LABEL = { explee: 'Explee', krabat: 'Krabat', distribute: 'distribute.you', coldrig: 'ColdRig', replyio: 'Reply.io' };

export function otherProvider(name) {
  return Object.hasOwn(OTHER, name) ? OTHER[name] : null;
}

export function checkProvider(name) {
  const p = name === undefined || name === null || name === '' ? 'explee' : String(name);
  if (!PROVIDERS.includes(p)) throw Object.assign(new Error(`Ofrues i panjohur: ${p} (${PROVIDERS.join(', ')})`), { status: 400 });
  return p;
}

export function makeClient(provider, key, opts) {
  return (otherProvider(provider)?.createClient ?? expleeClient)(key, opts);
}

export function syncFor(provider) {
  return otherProvider(provider)?.syncAccount ?? expleeSync;
}

export function providerOf(db, accountId) {
  const r = db.prepare('SELECT provider FROM accounts WHERE id=?').get(accountId);
  if (!r) throw Object.assign(new Error(`Llogaria ${accountId} nuk ekziston`), { status: 404 });
  return r.provider ?? 'explee';
}

/** Per veprimet qe ekzistojne vetem te Explee: refuzon qarte ne vend qe te dergoje nje kerkese te gabuar. */
export function assertExplee(db, accountId, what) {
  const p = providerOf(db, accountId);
  if (p !== 'explee') throw Object.assign(new Error(`${what} funksionon vetem per llogari Explee; llogaria ${accountId} eshte ${LABEL[p]}`), { status: 400 });
}

/** Import lead-esh: Explee (fushate e ndalur nga AI-ja e tyre), ColdRig (fushate nga offer + sequence jone) dhe Reply.io (sekuence jone, e pa nisur). Kthen ofruesin. */
export function assertImportable(db, accountId, what) {
  const p = providerOf(db, accountId);
  if (p !== 'explee' && p !== 'coldrig' && p !== 'replyio') throw Object.assign(new Error(`${what} funksionon vetem per llogari Explee ose ColdRig (ose Reply.io); llogaria ${accountId} eshte ${LABEL[p]}`), { status: 400 });
  return p;
}
