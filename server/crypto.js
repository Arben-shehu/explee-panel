/**
 * AES-256-GCM for the Explee API keys stored in the database (same scheme as bclaude).
 * The key lives in PANEL_ENCRYPTION_KEY, apart from the admin code, so rotating
 * the admin code does not lose the stored keys.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function createCrypto(secret) {
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('PANEL_ENCRYPTION_KEY mungon ose eshte shume i shkurter');
  const key = createHash('sha256').update(secret, 'utf8').digest();
  return {
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return [iv, data, cipher.getAuthTag()].map((b) => b.toString('base64url')).join('.');
    },
    decrypt(packed) {
      const [iv, data, tag] = String(packed).split('.').map((p) => Buffer.from(p, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    },
  };
}

/** Constant-time string compare (hashes first so lengths never leak). */
export function safeEqual(a, b) {
  const h = (v) => createHash('sha256').update(String(v ?? '')).digest();
  return typeof a === 'string' && a !== '' && timingSafeEqual(h(a), h(b));
}
