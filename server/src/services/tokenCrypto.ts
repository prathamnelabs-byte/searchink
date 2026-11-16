/**
 * Token encryption at rest (plan task 4.1 - "**encrypted** token storage").
 *
 * AES-256-GCM: authenticated encryption, so a token cannot be silently
 * tampered with in the database and decrypted into something else. The
 * authentication tag is verified on read and a mismatch throws rather than
 * returning partial plaintext.
 *
 * The key is derived from SESSION_SECRET with scrypt, not supplied separately.
 * That is a deliberate coupling: rotating the session secret then also
 * invalidates every stored token, so the blast radius of losing that one secret
 * is "everybody signs in again" rather than "every integration is quietly
 * readable". The cost is that a secret rotation disconnects connectors - which
 * is the safe direction to fail in.
 *
 * Format: `v1:<iv>:<tag>:<ciphertext>` (all base64). The version prefix means a
 * future scheme can coexist with rows written by this one.
 */
import crypto from 'node:crypto';
import { config } from '../config.js';

const PREFIX = 'v1';
/** 96-bit nonce is the GCM recommendation and the max safe default. */
const IV_BYTES = 12;
const KEY_BYTES = 32; // AES-256
const SALT = 'nelabs.search.token.v1';

let cachedKey: Buffer | null = null;

/**
 * scrypt rather than a bare hash: SESSION_SECRET is a passphrase, not a key,
 * and scrypt is what makes an offline guess against a leaked ciphertext
 * expensive. Cached because it is intentionally slow.
 */
function key(): Buffer {
  if (cachedKey) return cachedKey;
  const secret = config.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is required to encrypt tokens');
  cachedKey = crypto.scryptSync(secret, SALT, KEY_BYTES, { N: 16384, r: 8, p: 1 });
  return cachedKey;
}

export function encryptToken(plaintext: string): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [PREFIX, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

/**
 * Decrypt a stored token.
 *
 * Throws on anything wrong: bad format, wrong key, or a tampered ciphertext.
 * It never returns a partially-decrypted value, because a token used with a
 * corrupted middle section would fail at the provider in a way that is much
 * harder to diagnose than a throw here.
 */
export function decryptToken(blob: string): string {
  const parts = blob.split(':');
  if (parts.length !== 4 || parts[0] !== PREFIX) {
    throw new Error('unrecognised token blob format');
  }
  const [, ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64!, 'base64');
  const tag = Buffer.from(tagB64!, 'base64');
  const ct = Buffer.from(ctB64!, 'base64');
  if (iv.length !== IV_BYTES) throw new Error('bad IV length');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  // final() verifies the tag; a tampered row throws here.
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return pt.toString('utf8');
}

/** True when the blob decrypts under the current key. Used to detect rotation. */
export function canDecrypt(blob: string): boolean {
  try {
    decryptToken(blob);
    return true;
  } catch {
    return false;
  }
}
