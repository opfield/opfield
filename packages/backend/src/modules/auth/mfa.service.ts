import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import * as OTPAuth from 'otpauth';
import { inject, injectable } from 'tsyringe';
import { TOKENS } from '@/container.js';
import type { DrizzleClient } from '@/db/client.js';
import { permissionGroups, userPasskeys, userRecoveryCodes, users, userTotpFactors } from '@/db/schema/index.js';
import { passwordHashPool } from '@/lib/password-hash-pool.js';
import { AppError } from '@/middleware/error-handler.js';
import type { CacheService } from '@/services/cache.service.js';
import type { CryptoService } from '@/services/crypto.service.js';
import { AccountSignInThrottle, type SignInClient } from './account-sign-in-throttle.js';
import { bumpKnownDeviceEpoch } from './known-device-epoch.js';
import { clearMfaFailures, MfaFailureLimit } from './mfa-failure-limit.js';

const TOTP_SETUP_TTL_SECONDS = 10 * 60;
const MAX_MFA_LOGIN_ATTEMPTS = 5;
const TOTP_PERIOD_SECONDS = 30;
const TOTP_WINDOW = 1;
// Longer than any accepted code stays valid (the current step and one on either side).
const TOTP_LAST_STEP_TTL_SECONDS = (2 * TOTP_WINDOW + 2) * TOTP_PERIOD_SECONDS;

const CONSUME_MFA_LOGIN_CHALLENGE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return '' end
redis.call('DEL', KEYS[1])
return raw
`;

// Takes one of the challenge's attempts before its code is checked (parallel guesses cannot exceed the limit) and
// returns the challenge, or '' when it is gone or used up.
const TAKE_MFA_LOGIN_ATTEMPT_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return '' end
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then
  redis.call('DEL', KEYS[1])
  return ''
end
local challenge = cjson.decode(raw)
local attempts = (tonumber(challenge.attempts) or 0) + 1
if attempts > tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1])
  return ''
end
challenge.attempts = attempts
redis.call('SET', KEYS[1], cjson.encode(challenge), 'PX', ttl)
return raw
`;

// Accepts a TOTP time step only when it is newer than the last one accepted for the user: a code is used once.
const CLAIM_TOTP_STEP_SCRIPT = `
local last = tonumber(redis.call('GET', KEYS[1]) or '-1')
if tonumber(ARGV[1]) <= last then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

interface PendingTotpSetup {
  encryptedSecret: { encryptedKey: string; encryptedDek: string };
}

interface PendingMfaLogin {
  userId: string;
  authMethod: 'password' | 'email_otp';
  attempts: number;
}

interface PendingMfaEnrollment {
  userId: string;
  authMethod: 'password' | 'email_otp';
}

interface PendingStepUp {
  userId: string;
}

const STEP_UP_TTL_SECONDS = 5 * 60;
/** How long a fresh password or email code lets a session without a second factor enroll its first one. */
export const ACCOUNT_PROOF_TTL_SECONDS = 10 * 60;
const MAX_STEP_UP_FAILURES = 5;
const STEP_UP_FAILURE_WINDOW_SECONDS = 15 * 60;
/** A recovery code as issued: ten hex digits, upper case. Anything else is refused without hashing. */
const RECOVERY_CODE_PATTERN = /^[0-9A-F]{10}$/;
/** Recovery codes stored as a keyed SHA-256 (codes from before it are bcrypt hashes). */
const KEYED_RECOVERY_CODE_PREFIX = 'hmac-sha256:';

function stepUpKey(sessionId: string): string {
  return `mfa:step-up:${createHash('sha256').update(sessionId).digest('base64url')}`;
}

function accountProofKey(sessionId: string): string {
  return `mfa:account-proof:${createHash('sha256').update(sessionId).digest('base64url')}`;
}

function stepUpFailuresKey(userId: string): string {
  return `mfa:step-up:failures:${userId}`;
}

function createTotp(secret?: string, label?: string) {
  return new OTPAuth.TOTP({
    issuer: 'Opfield',
    label,
    algorithm: 'SHA1',
    digits: 6,
    period: TOTP_PERIOD_SECONDS,
    ...(secret ? { secret } : { secret: new OTPAuth.Secret({ size: 20 }) }),
  });
}

@injectable()
export class MfaService {
  private readonly signInThrottle: AccountSignInThrottle;
  private readonly failureLimit: MfaFailureLimit;

  constructor(
    @inject(TOKENS.DrizzleClient) private readonly db: DrizzleClient,
    private readonly cacheService: CacheService,
    private readonly cryptoService: CryptoService
  ) {
    this.signInThrottle = new AccountSignInThrottle(cacheService);
    this.failureLimit = new MfaFailureLimit(cacheService, async (userId) => {
      const user = await this.db.query.users.findFirst({ where: eq(users.id, userId), columns: { email: true } });
      return user?.email;
    });
  }

  async isOpfieldMfaRequired(userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({
        authMethod: users.authMethod,
        require2fa: sql<boolean>`${permissionGroups.require2fa} OR EXISTS (SELECT 1 FROM permission_groups g WHERE g.id = ANY(${users.additionalGroupIds}) AND g.require_2fa)`,
      })
      .from(users)
      .innerJoin(permissionGroups, eq(permissionGroups.id, users.groupId))
      .where(eq(users.id, userId))
      .limit(1);
    return Boolean(row?.require2fa && row.authMethod !== 'oidc');
  }

  async getStatus(
    userId: string
  ): Promise<{ totpConfigured: boolean; passkeyCount: number; recoveryCodeCount: number }> {
    const factor = await this.db.query.userTotpFactors.findFirst({ where: eq(userTotpFactors.userId, userId) });
    const [codes, passkeys] = await Promise.all([
      this.db
        .select({ id: userRecoveryCodes.id })
        .from(userRecoveryCodes)
        .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt))),
      this.db.select({ id: userPasskeys.id }).from(userPasskeys).where(eq(userPasskeys.userId, userId)),
    ]);
    return { totpConfigured: Boolean(factor), passkeyCount: passkeys.length, recoveryCodeCount: codes.length };
  }

  async requiresLocalMfa(userId: string): Promise<boolean> {
    const { totpConfigured, passkeyCount } = await this.getStatus(userId);
    return totpConfigured || passkeyCount > 0;
  }

  async beginTotpSetup(userId: string, email: string): Promise<{ secret: string; uri: string }> {
    const existing = await this.db.query.userTotpFactors.findFirst({ where: eq(userTotpFactors.userId, userId) });
    if (existing)
      throw new AppError(
        409,
        'TOTP_ALREADY_CONFIGURED',
        'TOTP is already configured; contact an administrator to reset MFA'
      );
    const totp = createTotp(undefined, email);
    const secret = totp.secret.base32;
    await this.cacheService.set<PendingTotpSetup>(
      `mfa:totp:setup:${userId}`,
      { encryptedSecret: this.cryptoService.encryptString(secret) },
      TOTP_SETUP_TTL_SECONDS
    );
    return { secret, uri: totp.toString() };
  }

  async confirmTotpSetup(userId: string, code: string): Promise<string[]> {
    const key = `mfa:totp:setup:${userId}`;
    const pending = await this.cacheService.get<PendingTotpSetup>(key);
    if (!pending) throw new AppError(400, 'TOTP_SETUP_EXPIRED', 'TOTP setup has expired');
    const secret = this.cryptoService.decryptString(pending.encryptedSecret);
    if (!this.isValidTotp(secret, code)) throw new AppError(400, 'INVALID_TOTP_CODE', 'Invalid authentication code');
    const claimed = await this.cacheService.take<PendingTotpSetup>(key);
    if (!claimed || JSON.stringify(claimed.encryptedSecret) !== JSON.stringify(pending.encryptedSecret)) {
      throw new AppError(400, 'TOTP_SETUP_EXPIRED', 'TOTP setup has expired');
    }
    await this.db
      .insert(userTotpFactors)
      .values({
        userId,
        encryptedSecret: JSON.stringify(pending.encryptedSecret),
        verifiedAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: userTotpFactors.userId,
        set: {
          encryptedSecret: JSON.stringify(pending.encryptedSecret),
          verifiedAt: new Date(),
          updatedAt: new Date(),
        },
      });
    // A new factor ends the known-device cookies issued before it (they no longer prove a full sign-in).
    await bumpKnownDeviceEpoch(this.cacheService, userId);
    return this.regenerateRecoveryCodes(userId);
  }

  /** Checks a code of the user's authenticator; each time step is accepted once (a seen code is refused). */
  async verifyTotp(userId: string, code: string): Promise<boolean> {
    const factor = await this.db.query.userTotpFactors.findFirst({ where: eq(userTotpFactors.userId, userId) });
    if (!factor) return false;
    let step: number | null = null;
    try {
      const encryptedSecret = JSON.parse(factor.encryptedSecret) as PendingTotpSetup['encryptedSecret'];
      if (!encryptedSecret.encryptedKey || !encryptedSecret.encryptedDek) return false;
      step = this.matchingTotpStep(this.cryptoService.decryptString(encryptedSecret), code);
    } catch {
      return false;
    }
    if (step === null) return false;
    const claimed = await this.cacheService
      .getClient()
      .eval(CLAIM_TOTP_STEP_SCRIPT, 1, `mfa:totp:last-step:${userId}`, step, TOTP_LAST_STEP_TTL_SECONDS);
    return Number(claimed) === 1;
  }

  async beginLoginChallenge(userId: string, authMethod: 'password' | 'email_otp'): Promise<string> {
    const challengeId = randomBytes(18).toString('base64url');
    await this.cacheService.set<PendingMfaLogin>(
      `mfa:login:${challengeId}`,
      { userId, authMethod, attempts: 0 },
      TOTP_SETUP_TTL_SECONDS
    );
    return challengeId;
  }

  async beginEnrollmentChallenge(userId: string, authMethod: 'password' | 'email_otp'): Promise<string> {
    const token = randomBytes(24).toString('base64url');
    await this.cacheService.set<PendingMfaEnrollment>(
      `mfa:enrollment:${token}`,
      { userId, authMethod },
      TOTP_SETUP_TTL_SECONDS
    );
    return token;
  }

  /** The pending enrollment, or null; it ends once the account has a second factor (enrolled elsewhere meanwhile). */
  async getEnrollmentChallenge(token: string): Promise<PendingMfaEnrollment | null> {
    const key = `mfa:enrollment:${token}`;
    const pending = await this.cacheService.get<PendingMfaEnrollment>(key);
    if (!pending) return null;
    if (await this.requiresLocalMfa(pending.userId)) {
      await this.cacheService.delete(key);
      return null;
    }
    return pending;
  }

  async completeEnrollmentChallenge(token: string): Promise<PendingMfaEnrollment | null> {
    const key = `mfa:enrollment:${token}`;
    const pending = await this.cacheService.get<PendingMfaEnrollment>(key);
    if (pending) await this.cacheService.delete(key);
    return pending;
  }

  async verifyLoginChallenge(
    challengeId: string,
    input: { totpCode?: string; recoveryCode?: string },
    client: SignInClient = {}
  ): Promise<{ userId: string; authMethod: 'password' | 'email_otp' } | null> {
    const key = `mfa:login:${challengeId}`;
    const raw = await this.cacheService.getClient().eval(TAKE_MFA_LOGIN_ATTEMPT_SCRIPT, 1, key, MAX_MFA_LOGIN_ATTEMPTS);
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const pending = JSON.parse(raw) as PendingMfaLogin;
    const subject = { userId: pending.userId };
    await this.signInThrottle.beginAttempt(subject, 'mfa', client);
    // The account's daily budget of wrong codes (MfaFailureLimit), taken before the code is checked. A code that was
    // not checked (the budget is used up, or the check failed) gives the sign-in throttle its attempt back.
    let failures = 0;
    let valid: boolean;
    try {
      failures = await this.failureLimit.begin(pending.userId);
      valid = input.totpCode
        ? await this.verifyTotp(pending.userId, input.totpCode)
        : input.recoveryCode
          ? await this.useRecoveryCode(pending.userId, input.recoveryCode)
          : false;
    } catch (error) {
      if (failures > 0) await this.failureLimit.succeeded(pending.userId).catch(() => undefined);
      await this.signInThrottle.attemptSucceeded(subject, client).catch(() => undefined);
      throw error;
    }
    if (!valid) {
      await this.failureLimit.failed(pending.userId, input.totpCode ? 'totp' : 'recovery_code', failures);
      return null;
    }
    await this.failureLimit.succeeded(pending.userId);
    await this.signInThrottle.attemptSucceeded(subject, client);
    return this.consumeLoginChallenge(key);
  }

  async getLoginChallenge(challengeId: string): Promise<PendingMfaLogin | null> {
    return this.cacheService.get<PendingMfaLogin>(`mfa:login:${challengeId}`);
  }

  async completeVerifiedLoginChallenge(
    challengeId: string
  ): Promise<{ userId: string; authMethod: 'password' | 'email_otp' } | null> {
    return this.consumeLoginChallenge(`mfa:login:${challengeId}`);
  }

  private async consumeLoginChallenge(
    key: string
  ): Promise<{ userId: string; authMethod: 'password' | 'email_otp' } | null> {
    const raw = await this.cacheService.getClient().eval(CONSUME_MFA_LOGIN_CHALLENGE_SCRIPT, 1, key);
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const pending = JSON.parse(raw) as PendingMfaLogin;
    return { userId: pending.userId, authMethod: pending.authMethod };
  }

  async regenerateRecoveryCodes(userId: string): Promise<string[]> {
    const codes = Array.from({ length: 10 }, () => randomBytes(5).toString('hex').toUpperCase());
    await this.db.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await this.db
      .insert(userRecoveryCodes)
      .values(codes.map((code) => ({ userId, codeHash: this.recoveryCodeHash(code) })));
    return codes;
  }

  /** The stored form of a recovery code: a keyed hash, checked in one comparison without bcrypt. */
  private recoveryCodeHash(code: string): string {
    const key = this.cryptoService.deriveScopedSecret('mfa-recovery-code');
    return `${KEYED_RECOVERY_CODE_PREFIX}${createHmac('sha256', key).update(code).digest('base64url')}`;
  }

  /**
   * Uses an unused recovery code of the user. A keyed code is found by its hash; only codes stored before keyed
   * hashing (bcrypt) need a comparison each, in the password hash pool, until the user generates new codes.
   */
  private async useRecoveryCode(userId: string, input: string): Promise<boolean> {
    const code = input.trim().toUpperCase();
    if (!RECOVERY_CODE_PATTERN.test(code)) return false;
    const candidates = await this.db
      .select({ id: userRecoveryCodes.id, codeHash: userRecoveryCodes.codeHash })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt)));
    const keyed = Buffer.from(this.recoveryCodeHash(code));
    const matchesKeyed = (stored: string) => {
      const candidate = Buffer.from(stored);
      return candidate.length === keyed.length && timingSafeEqual(candidate, keyed);
    };
    const ordered = [
      ...candidates.filter((candidate) => candidate.codeHash.startsWith(KEYED_RECOVERY_CODE_PREFIX)),
      ...candidates.filter((candidate) => !candidate.codeHash.startsWith(KEYED_RECOVERY_CODE_PREFIX)),
    ];
    for (const candidate of ordered) {
      const matches = candidate.codeHash.startsWith(KEYED_RECOVERY_CODE_PREFIX)
        ? matchesKeyed(candidate.codeHash)
        : await passwordHashPool.compare(code, candidate.codeHash);
      if (!matches) continue;
      const updated = await this.db
        .update(userRecoveryCodes)
        .set({ usedAt: new Date() })
        .where(and(eq(userRecoveryCodes.id, candidate.id), isNull(userRecoveryCodes.usedAt)))
        .returning({ id: userRecoveryCodes.id });
      return updated.length === 1;
    }
    return false;
  }

  async resetMfa(userId: string): Promise<void> {
    await bumpKnownDeviceEpoch(this.cacheService, userId);
    await clearMfaFailures(this.cacheService, userId);
    await this.db.delete(userTotpFactors).where(eq(userTotpFactors.userId, userId));
    await this.db.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await this.db.delete(userPasskeys).where(eq(userPasskeys.userId, userId));
    await this.cacheService.delete(`mfa:totp:setup:${userId}`);
  }

  /**
   * Record that this browser session just proved possession of an existing
   * second factor. Second-factor changes accept the proof for a short window
   * so a reset-and-reconfigure or passkey ceremony needs only one prompt.
   */
  async grantStepUp(userId: string, sessionId: string, ttlSeconds: number = STEP_UP_TTL_SECONDS): Promise<void> {
    await this.cacheService.delete(stepUpFailuresKey(userId));
    await this.cacheService.set<PendingStepUp>(stepUpKey(sessionId), { userId }, ttlSeconds);
  }

  /** Verify a TOTP or recovery code as a step-up proof for the current session. */
  async verifyStepUpCode(
    userId: string,
    sessionId: string,
    input: { totpCode?: string; recoveryCode?: string }
  ): Promise<boolean> {
    // The attempt is counted before the code is checked (INCR is atomic), so parallel requests cannot all pass the
    // lock; a correct code clears the count (grantStepUp).
    const failuresKey = stepUpFailuresKey(userId);
    const attempts = await this.cacheService.incr(failuresKey);
    if (attempts === 1) await this.cacheService.expire(failuresKey, STEP_UP_FAILURE_WINDOW_SECONDS);
    if (attempts > MAX_STEP_UP_FAILURES) {
      throw new AppError(429, 'MFA_STEP_UP_LOCKED', 'Too many failed verification attempts. Try again later.');
    }
    const valid = input.totpCode
      ? await this.verifyTotp(userId, input.totpCode)
      : input.recoveryCode
        ? await this.useRecoveryCode(userId, input.recoveryCode)
        : false;
    if (!valid) return false;
    await this.grantStepUp(userId, sessionId);
    return true;
  }

  /**
   * Record that this browser session just proved the account's sign-in factor again (its password or an email code).
   * It lets an account without a second factor enroll its first one; it never stands in for an existing second factor.
   */
  async grantAccountProof(userId: string, sessionId: string): Promise<void> {
    await this.cacheService.set<PendingStepUp>(accountProofKey(sessionId), { userId }, ACCOUNT_PROOF_TTL_SECONDS);
  }

  /**
   * Adding, replacing or removing a second factor requires a fresh proof of an
   * existing one. An account without any factor enrolls its first one after a
   * fresh password or email code (grantAccountProof), not on the strength of an
   * open session alone.
   */
  async assertSecondFactorChangeAllowed(userId: string, sessionId: string): Promise<void> {
    const grant = await this.cacheService.get<PendingStepUp>(stepUpKey(sessionId));
    if (grant?.userId === userId) return;
    if (!(await this.requiresLocalMfa(userId))) {
      const proof = await this.cacheService.get<PendingStepUp>(accountProofKey(sessionId));
      if (proof?.userId === userId) return;
      throw new AppError(
        403,
        'ACCOUNT_PROOF_REQUIRED',
        'Confirm your password or an email code before adding a second factor'
      );
    }
    throw new AppError(
      403,
      'MFA_STEP_UP_REQUIRED',
      'Confirm with your authenticator app, a recovery code or a passkey before changing second factors'
    );
  }

  async resetTotp(userId: string): Promise<void> {
    await this.db.delete(userTotpFactors).where(eq(userTotpFactors.userId, userId));
    await this.db.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await this.cacheService.delete(`mfa:totp:setup:${userId}`);
  }

  private isValidTotp(secret: string, code: string): boolean {
    return this.matchingTotpStep(secret, code) !== null;
  }

  /** The time step `code` belongs to (the current one or a neighbour), or null when it matches none. */
  private matchingTotpStep(secret: string, code: string): number | null {
    const timestamp = Date.now();
    const delta = createTotp(secret).validate({ token: code, window: TOTP_WINDOW, timestamp });
    if (delta === null) return null;
    return Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS) + delta;
  }
}
