import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { getEnv } from '@/config/env.js';

/**
 * Where sessions live in the key-value store. A session is stored under an HMAC of its cookie value, keyed by a
 * secret only the server holds, so the keys (and the per-user sets that list them) never carry a value that works
 * as a cookie, and a record written into the store without the secret names no cookie. Releases before 2.13.10
 * stored a session under its cookie value; such a record is moved to its new key the first time it is read.
 */
export const LEGACY_SESSION_PREFIX = 'session:';
export const SESSION_KEY_PREFIX = 'session:v2:';

const SESSION_HANDLE_PATTERN = /^[0-9a-f]{64}$/;
const SEALED_REFERENCE_PREFIX = 'sealed:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function serverKey(purpose: string): Buffer {
  return createHash('sha256').update(`opfield-${purpose}:${getEnv().PKI_MASTER_KEY}`).digest();
}

/** The stored name of a session: an HMAC of its cookie value. */
export function sessionHandle(sessionId: string): string {
  return createHmac('sha256', serverKey('session-key')).update(sessionId).digest('hex');
}

/** Whether a member of a user's session set is a handle (otherwise it is a cookie value a legacy record listed). */
export function isSessionHandle(value: string): boolean {
  return SESSION_HANDLE_PATTERN.test(value);
}

export function sessionKeyForHandle(handle: string): string {
  return `${SESSION_KEY_PREFIX}${handle}`;
}

/** The key a session with this cookie value is stored under. */
export function sessionStorageKey(sessionId: string): string {
  return sessionKeyForHandle(sessionHandle(sessionId));
}

export function legacySessionKey(sessionId: string): string {
  return `${LEGACY_SESSION_PREFIX}${sessionId}`;
}

/** The cookie value of a legacy session key (`session:` and a value without a colon), or null. */
export function legacySessionIdFromKey(key: string): string | null {
  if (!key.startsWith(LEGACY_SESSION_PREFIX)) return null;
  const id = key.slice(LEGACY_SESSION_PREFIX.length);
  return id && !id.includes(':') ? id : null;
}

/** A session cookie value kept inside another session (impersonation), readable only with the server's secret. */
export function sealSessionReference(sessionId: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', serverKey('session-reference'), iv);
  const sealed = Buffer.concat([cipher.update(sessionId, 'utf8'), cipher.final()]);
  return `${SEALED_REFERENCE_PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url')}`;
}

/** The cookie value of a sealed reference; a reference stored before sealing is returned as it is. */
export function openSessionReference(value: string): string | null {
  if (!value.startsWith(SEALED_REFERENCE_PREFIX)) return value;
  try {
    const raw = Buffer.from(value.slice(SEALED_REFERENCE_PREFIX.length), 'base64url');
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const decipher = createDecipheriv('aes-256-gcm', serverKey('session-reference'), raw.subarray(0, IV_BYTES));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
