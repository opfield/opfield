import { sql } from 'drizzle-orm';
import type { DrizzleClient } from '@/db/client.js';
import { AppError } from '@/middleware/error-handler.js';
import { rateLimitAddress } from '@/middleware/rate-limit.js';
import type { CacheService } from '@/services/cache.service.js';

/** Client registrations that never got a grant kept at once; a new one removes the oldest beyond it. */
export const MAX_UNGRANTED_OAUTH_CLIENTS = 500;
/** Registrations one client address (an IPv6 one by its /64) may make a day. */
export const OAUTH_REGISTRATIONS_PER_ADDRESS_PER_DAY = 100;
/** One audit entry per client address in this window; later registrations from it in the window are counted in it. */
export const OAUTH_REGISTRATION_AUDIT_WINDOW_SECONDS = 60 * 60;

const DAY_SECONDS = 24 * 60 * 60;

/** A client that was never granted anything: no grant time and no code or token of its own. */
export const UNGRANTED_OAUTH_CLIENT = sql`"oauth_clients"."last_grant_at" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "oauth_authorization_codes" "grant" WHERE "grant"."client_id" = "oauth_clients"."client_id")
  AND NOT EXISTS (SELECT 1 FROM "oauth_refresh_tokens" "grant" WHERE "grant"."client_id" = "oauth_clients"."client_id")
  AND NOT EXISTS (SELECT 1 FROM "oauth_access_tokens" "grant" WHERE "grant"."client_id" = "oauth_clients"."client_id")`;

export interface RegistrationAdmission {
  /** This registration writes the address's audit entry of the window (the first one in it). */
  audit: boolean;
}

/**
 * Admits an anonymous registration from `clientIp`: 429 over the address's daily budget. Tells whether it is the
 * first of its address in the audit window, so the audit log gets one entry per address and window, not one per call.
 */
export async function admitOAuthRegistration(
  cache: Pick<CacheService, 'incr' | 'expire' | 'setIfAbsent'>,
  clientIp: string | undefined
): Promise<RegistrationAdmission> {
  const address = rateLimitAddress(clientIp ?? '');
  const budgetKey = `oauth:register:daily:${address}`;
  const registrations = await cache.incr(budgetKey);
  if (registrations === 1) await cache.expire(budgetKey, DAY_SECONDS);
  if (registrations > OAUTH_REGISTRATIONS_PER_ADDRESS_PER_DAY) {
    throw new AppError(
      429,
      'RATE_LIMIT_EXCEEDED',
      'Too many OAuth client registrations from this address today. Reuse a registered client or try again tomorrow.',
      { retryAfterSeconds: 60 * 60 }
    );
  }
  const audit = await cache.setIfAbsent(
    `oauth:register:audited:${address}`,
    true,
    OAUTH_REGISTRATION_AUDIT_WINDOW_SECONDS
  );
  return { audit };
}

/** Removes the oldest never-granted clients beyond MAX_UNGRANTED_OAUTH_CLIENTS; returns how many went. */
export async function evictUngrantedOAuthClients(db: Pick<DrizzleClient, 'execute'>): Promise<number> {
  const result = await db.execute(sql`DELETE FROM "oauth_clients" WHERE "client_id" IN (
    SELECT "client_id" FROM "oauth_clients" WHERE ${UNGRANTED_OAUTH_CLIENT}
    ORDER BY "created_at" DESC, "client_id" DESC OFFSET ${MAX_UNGRANTED_OAUTH_CLIENTS}
  )`);
  return Number((result as { rowCount?: number | null } | null)?.rowCount ?? 0);
}
