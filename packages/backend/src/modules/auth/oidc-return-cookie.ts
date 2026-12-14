import { createHmac, timingSafeEqual } from 'node:crypto';
import { getEnv } from '@/config/env.js';

/**
 * Where an OIDC sign-in returns to travels in a cookie of the browser that started it, signed together with the
 * sign-in's state, instead of in the server-side sign-in state: an anonymous sign-in start then stores only a fixed
 * small record. The longest address taken still fits a cookie once encoded.
 */
export const OIDC_RETURN_COOKIE_NAME = 'opfield_oidc_return';
export const OIDC_RETURN_TO_MAX_LENGTH = 2_800;

function signature(state: string, returnTo: string): string {
  return createHmac('sha256', `opfield-oidc-return:${getEnv().PKI_MASTER_KEY}`)
    .update(state)
    .update('\n')
    .update(returnTo)
    .digest('base64url');
}

/** The cookie value carrying `returnTo` for the sign-in with this state. */
export function signOidcReturnTo(state: string, returnTo: string): string {
  return `${Buffer.from(returnTo, 'utf8').toString('base64url')}.${signature(state, returnTo)}`;
}

/** The return address of the cookie when it was signed for this state, otherwise null. */
export function readOidcReturnTo(state: string, value: string | undefined): string | null {
  if (!value) return null;
  const separator = value.indexOf('.');
  if (separator <= 0) return null;
  const returnTo = Buffer.from(value.slice(0, separator), 'base64url').toString('utf8');
  if (!returnTo || returnTo.length > OIDC_RETURN_TO_MAX_LENGTH) return null;
  const expected = Buffer.from(signature(state, returnTo));
  const actual = Buffer.from(value.slice(separator + 1));
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? returnTo : null;
}
