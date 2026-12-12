/** Cili ofrues ka cdo llogari. Explee mbetet rruga e vjeter; te tjeret jane module me grepa opsionale (PROJECT, importOptions, runImport, previewImport, IMPORT_DOC, IMPORT_INPUT, ACTION_DOC, API_BASE, API_PATH). */
import { createClient as expleeClient } from './explee.js';
import { syncAccount as expleeSync } from './sync.js';
import * as krabat from './krabat.js';
import * as distribute from './distribute.js';
import * as coldrig from './coldrig.js';
import * as smartlead from './smartlead.js';
import * as instantly from './instantly.js';
import * as saleshandy from './saleshandy.js';
import * as woodpecker from './woodpecker.js';
import * as replyio from './replyio.js';

export const PROVIDERS = ['explee', 'krabat', 'distribute', 'coldrig', 'smartlead', 'instantly', 'saleshandy', 'woodpecker', 'replyio'];
const OTHER = { krabat, distribute, coldrig, smartlead, instantly, saleshandy, woodpecker, replyio };

export const LABEL = { explee: 'Explee', krabat: 'Krabat', distribute: 'distribute.you', coldrig: 'ColdRig', smartlead: 'Smartlead', instantly: 'Instantly', saleshandy: 'Saleshandy', woodpecker: 'Woodpecker', replyio: 'Reply.io' };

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

/** Ofruesit qe mund te importojne: Explee dhe cdo moduli qe eksporton `runImport` (shiko imports.js). */
export const importable = (p) => p === 'explee' || typeof otherProvider(p)?.runImport === 'function';

/** Moduli i ofruesve te importueshem (pa Explee), ne renditjen e PROVIDERS: per pershkrimin dhe fushat e import_leads. */
export const importVendors = () => PROVIDERS.filter((p) => p !== 'explee' && importable(p)).map((p) => ({ name: p, label: LABEL[p], mod: otherProvider(p) }));

/** Import lead-esh: Explee (fushate e ndalur nga AI-ja e tyre) ose nje ofrues me `runImport` (fushate nga sequence jone). Kthen ofruesin. */
export function assertImportable(db, accountId, what) {
  const p = providerOf(db, accountId);
  if (!importable(p)) throw Object.assign(new Error(`${what} funksionon vetem per llogari ${PROVIDERS.filter(importable).map((x) => LABEL[x]).join(' ose ')}; llogaria ${accountId} eshte ${LABEL[p]}`), { status: 400 });
  return p;
}
