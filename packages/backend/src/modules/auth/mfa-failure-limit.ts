import { container } from '@/container.js';
import { createChildLogger } from '@/lib/logger.js';
import { AppError } from '@/middleware/error-handler.js';
import { AuditService } from '@/modules/audit/audit.service.js';
import type { CacheService } from '@/services/cache.service.js';
import { EventBusService } from '@/services/event-bus.service.js';

const logger = createChildLogger('MfaFailureLimit');

/** Wrong second-factor codes one account may have at sign-in within MFA_FAILURE_WINDOW_SECONDS, from all addresses. */
export const MFA_FAILURE_LIMIT = 20;
/** The window starts at the first failure and is not extended by later ones. */
export const MFA_FAILURE_WINDOW_SECONDS = 24 * 60 * 60;
/** Event bus channel of an account whose second factor is now refused at sign-in (security alerts). */
export const MFA_LOCKED_CHANNEL = 'auth.mfa.locked';

// Takes an attempt before the code is checked, so parallel guesses cannot pass the limit together. {1, n}: go ahead,
// n attempts are counted now; {0, seconds}: the limit is used up for that many more seconds.
const TAKE_ATTEMPT_SCRIPT = `
local failures = tonumber(redis.call('GET', KEYS[1]) or '0')
if failures >= tonumber(ARGV[1]) then
  local ttl = redis.call('TTL', KEYS[1])
  if ttl < 0 then
    redis.call('EXPIRE', KEYS[1], ARGV[2])
    ttl = tonumber(ARGV[2])
  end
  return {0, ttl}
end
failures = redis.call('INCR', KEYS[1])
if failures == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return {1, failures}
`;

// A correct code gives its attempt back: only failures count.
const RELEASE_ATTEMPT_SCRIPT = `
local failures = tonumber(redis.call('GET', KEYS[1]) or '0')
if failures > 0 then redis.call('DECR', KEYS[1]) end
return 0
`;

function failuresKey(userId: string, prefix = 'auth:mfa:failures:'): string {
  return `${prefix}${userId}`;
}

export type MfaFactor = 'totp' | 'recovery_code';

/** A daily failure budget other than the second factor's (MfaFailureLimit's defaults). */
export interface FailureBudget {
  keyPrefix: string;
  limit: number;
  windowSeconds: number;
  /** `details.method` of the audit entries. */
  auditMethod: string;
  lockedCode: string;
  lockedMessage: (hours: number) => string;
  /** Whether using the budget up publishes MFA_LOCKED_CHANNEL. */
  announceLock: boolean;
}

const MFA_FAILURE_BUDGET: FailureBudget = {
  keyPrefix: 'auth:mfa:failures:',
  limit: MFA_FAILURE_LIMIT,
  windowSeconds: MFA_FAILURE_WINDOW_SECONDS,
  auditMethod: 'mfa',
  lockedCode: 'MFA_LOCKED',
  lockedMessage: (hours) =>
    `Too many wrong authentication codes for this account. Try again in about ${hours} ${hours === 1 ? 'hour' : 'hours'}, or ask an administrator to reset your second factor.`,
  announceLock: true,
};

/** Wrong email sign-in codes one account may have within EMAIL_CODE_FAILURE_WINDOW_SECONDS from devices it has not used. */
export const EMAIL_CODE_FAILURE_LIMIT = 30;
export const EMAIL_CODE_FAILURE_WINDOW_SECONDS = 24 * 60 * 60;

export const EMAIL_CODE_FAILURE_BUDGET: FailureBudget = {
  keyPrefix: 'auth:email-otp:failures:',
  limit: EMAIL_CODE_FAILURE_LIMIT,
  windowSeconds: EMAIL_CODE_FAILURE_WINDOW_SECONDS,
  auditMethod: 'email_otp',
  lockedCode: 'EMAIL_CODE_LOCKED',
  lockedMessage: (hours) =>
    `Too many wrong email codes for this account. Try again in about ${hours} ${hours === 1 ? 'hour' : 'hours'}, or sign in from a device you used before.`,
  announceLock: false,
};

/**
 * The account's daily budget of wrong second-factor codes at sign-in, on top of the per-challenge and per-address
 * limits. A correct password does not touch it (it is not the sign-in throttle), so holding the password alone gives
 * at most MFA_FAILURE_LIMIT guesses a day. Every wrong code writes an audit entry; the one that uses the budget up
 * also publishes MFA_LOCKED_CHANNEL, which the security alerts deliver to the administrators.
 */
export class MfaFailureLimit {
  constructor(
    private readonly cache: Pick<CacheService, 'getClient'>,
    /** The account's email for the alert, when it can be read. */
    private readonly emailOf: (userId: string) => Promise<string | null | undefined> = async () => null,
    private readonly budget: FailureBudget = MFA_FAILURE_BUDGET
  ) {}

  /** Takes an attempt of the account before its code is checked; throws 429 while the budget is used up. */
  async begin(userId: string): Promise<number> {
    const { keyPrefix, limit, windowSeconds } = this.budget;
    const result = await this.cache
      .getClient()
      .eval(TAKE_ATTEMPT_SCRIPT, 1, failuresKey(userId, keyPrefix), limit, windowSeconds);
    const [allowed, value] = Array.isArray(result) ? result.map(Number) : [0, windowSeconds];
    if (allowed === 1) return value ?? 0;
    const retryAfterSeconds = Math.max(1, value || windowSeconds);
    const hours = Math.ceil(retryAfterSeconds / 3600);
    throw new AppError(429, this.budget.lockedCode, this.budget.lockedMessage(hours), { retryAfterSeconds });
  }

  /** The code was correct: its attempt does not count. */
  async succeeded(userId: string): Promise<void> {
    await this.cache.getClient().eval(RELEASE_ATTEMPT_SCRIPT, 1, failuresKey(userId, this.budget.keyPrefix));
  }

  /** The code was wrong: audited, and the failure that uses the budget up is announced. */
  async failed(userId: string, factor: MfaFactor | 'email_code', failures: number): Promise<void> {
    const locked = failures >= this.budget.limit;
    if (locked) logger.warn('Sign-in factor locked after repeated failures', { userId, factor, failures });
    if (container.isRegistered(AuditService)) {
      await container
        .resolve(AuditService)
        .log({
          userId,
          action: 'auth.login_failed',
          resourceType: 'session',
          details: {
            method: this.budget.auditMethod,
            factor,
            failures,
            ...(locked
              ? {
                  reason: this.budget.announceLock ? 'mfa_locked' : 'email_code_locked',
                  lockSeconds: this.budget.windowSeconds,
                }
              : {}),
          },
        })
        .catch(() => undefined);
    }
    if (locked && this.budget.announceLock && container.isRegistered(EventBusService)) {
      const email = await this.emailOf(userId).catch(() => null);
      container.resolve(EventBusService).publish(MFA_LOCKED_CHANNEL, { userId, email: email ?? null, failures });
    }
  }
}

/** Clears the account's second-factor failures (its second factor was reset). */
export async function clearMfaFailures(cache: Pick<CacheService, 'delete'>, userId: string): Promise<void> {
  await cache.delete(failuresKey(userId));
}
