import 'reflect-metadata';
import bcrypt from 'bcryptjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { passwordHashPool } from '@/lib/password-hash-pool.js';
import { AuditService } from '@/modules/audit/audit.service.js';
import type { CacheService } from '@/services/cache.service.js';
import { EventBusService } from '@/services/event-bus.service.js';
import { AccountSignInThrottle } from './account-sign-in-throttle.js';
import { knownDeviceToken, verifyKnownDeviceToken } from './known-device-cookie.js';
import { getKnownDeviceEpoch } from './known-device-epoch.js';
import { MfaService } from './mfa.service.js';
import { MFA_FAILURE_LIMIT, MFA_LOCKED_CHANNEL } from './mfa-failure-limit.js';

process.env.DATABASE_URL ||= 'http://localhost/db';
process.env.REDIS_URL ||= 'redis://localhost:6379';
process.env.PKI_MASTER_KEY ||= '0000000000000000000000000000000000000000000000000000000000000000';

/** Redis as the second-factor sign-in uses it: login challenges, the sign-in throttle (open) and the MFA budget. */
function memoryCache() {
  const values = new Map<string, unknown>();
  const evalScript = vi.fn(async (script: string, keyCount: number, ...args: unknown[]) => {
    const keys = args.slice(0, keyCount) as string[];
    const argv = args.slice(keyCount);
    if (script.includes("redis.call('PTTL', lockKey)")) return [0, 0];
    if (script.includes("redis.call('DECR', key)")) return 0;
    if (script.includes('attempts > tonumber(ARGV[1])')) {
      const raw = values.get(keys[0]!) as string | undefined;
      if (!raw) return '';
      const challenge = JSON.parse(raw);
      challenge.attempts = (challenge.attempts ?? 0) + 1;
      if (challenge.attempts > Number(argv[0])) {
        values.delete(keys[0]!);
        return '';
      }
      values.set(keys[0]!, JSON.stringify(challenge));
      return raw;
    }
    if (script.includes('failures >= tonumber(ARGV[1])')) {
      const failures = Number(values.get(keys[0]!) ?? 0);
      if (failures >= Number(argv[0])) return [0, 3600];
      values.set(keys[0]!, failures + 1);
      return [1, failures + 1];
    }
    if (script.includes('if failures > 0 then')) {
      const failures = Number(values.get(keys[0]!) ?? 0);
      if (failures > 0) values.set(keys[0]!, failures - 1);
      return 0;
    }
    if (script.includes("redis.call('DEL', KEYS[1])\nreturn raw")) {
      const raw = values.get(keys[0]!) ?? '';
      values.delete(keys[0]!);
      return raw;
    }
    throw new Error('unexpected Redis script');
  });
  const cache = {
    get: vi.fn(async (key: string) => {
      const value = values.get(key);
      return typeof value === 'string' && key.startsWith('mfa:login:') ? JSON.parse(value) : (value ?? null);
    }),
    set: vi.fn(async (key: string, value: unknown) => {
      values.set(key, key.startsWith('mfa:login:') ? JSON.stringify(value) : value);
    }),
    take: vi.fn(async (key: string) => {
      const value = values.get(key) ?? null;
      values.delete(key);
      return value;
    }),
    delete: vi.fn(async (key: string) => {
      values.delete(key);
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, next);
      return next;
    }),
    expire: vi.fn().mockResolvedValue(undefined),
    getClient: () => ({ eval: evalScript }),
  } as unknown as CacheService;
  return { cache, values };
}

/** Recovery codes of the users in a list the service reads and writes like its table. */
function recoveryCodeTable() {
  const rows: Array<{ id: string; userId: string; codeHash: string; usedAt: Date | null }> = [];
  const db = {
    delete: () => ({ where: async () => undefined }),
    insert: () => ({
      values: async (values: Array<{ userId: string; codeHash: string }>) => {
        for (const value of values) rows.push({ id: `code-${rows.length}`, ...value, usedAt: null });
      },
    }),
    select: () => ({
      from: () => ({
        where: async () => rows.filter((row) => !row.usedAt).map(({ id, codeHash }) => ({ id, codeHash })),
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => {
            const row = rows.find((candidate) => !candidate.usedAt);
            if (row) row.usedAt = new Date();
            return row ? [{ id: row.id }] : [];
          },
        }),
      }),
    }),
  };
  return { db, rows };
}

const crypto = { deriveScopedSecret: (context: string) => `secret:${context}` };

afterEach(() => {
  vi.restoreAllMocks();
  container.clearInstances();
});

describe('second-factor failures at sign-in', () => {
  it('stops accepting codes after the daily limit, from any address, and audits every wrong code', async () => {
    const auditLog = vi.fn().mockResolvedValue(true);
    const publish = vi.fn();
    container.registerInstance(AuditService, { log: auditLog } as unknown as AuditService);
    container.registerInstance(EventBusService, { publish } as unknown as EventBusService);
    const { cache, values } = memoryCache();
    const db = { query: { users: { findFirst: vi.fn().mockResolvedValue({ email: 'owner@example.com' }) } } };
    const service = new MfaService(db as never, cache, crypto as never);
    const verifyTotp = vi.spyOn(service, 'verifyTotp').mockResolvedValue(false);
    const throttle = new AccountSignInThrottle(cache);

    let refused: unknown = null;
    for (let round = 0; round < 15 && !refused; round += 1) {
      const ip = `198.51.100.${round % 10}`;
      // The holder of the password passes the first factor again: the sign-in throttle gives the attempt back.
      await throttle.attemptSucceeded({ userId: 'user-1' }, { ip });
      const challengeId = await service.beginLoginChallenge('user-1', 'password');
      for (let guess = 0; guess < 2 && !refused; guess += 1) {
        refused = await service
          .verifyLoginChallenge(challengeId, { totpCode: '000000' }, { ip })
          .then(() => null)
          .catch((error: unknown) => error);
      }
    }

    expect(refused).toMatchObject({ statusCode: 429, code: 'MFA_LOCKED' });
    expect(verifyTotp).toHaveBeenCalledTimes(MFA_FAILURE_LIMIT);
    expect(values.get('auth:mfa:failures:user-1')).toBe(MFA_FAILURE_LIMIT);
    const failures = auditLog.mock.calls.filter(([entry]) => entry.action === 'auth.login_failed');
    expect(failures).toHaveLength(MFA_FAILURE_LIMIT);
    expect(failures[0]![0]).toMatchObject({ userId: 'user-1', details: { method: 'mfa', factor: 'totp' } });
    expect(failures.at(-1)![0]).toMatchObject({ details: { reason: 'mfa_locked', failures: MFA_FAILURE_LIMIT } });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(MFA_LOCKED_CHANNEL, {
      userId: 'user-1',
      email: 'owner@example.com',
      failures: MFA_FAILURE_LIMIT,
    });

    // A correct code while the limit is used up is not checked either.
    verifyTotp.mockResolvedValue(true);
    const challengeId = await service.beginLoginChallenge('user-1', 'password');
    await expect(service.verifyLoginChallenge(challengeId, { totpCode: '123456' })).rejects.toMatchObject({
      code: 'MFA_LOCKED',
    });
    expect(verifyTotp).toHaveBeenCalledTimes(MFA_FAILURE_LIMIT);
  });

  it('does not count a correct code as a failure', async () => {
    const { cache, values } = memoryCache();
    const service = new MfaService({} as never, cache, crypto as never);
    vi.spyOn(service, 'verifyTotp').mockImplementation(async (_userId, code) => code === '123456');

    const first = await service.beginLoginChallenge('user-1', 'password');
    await expect(service.verifyLoginChallenge(first, { totpCode: '000000' })).resolves.toBeNull();
    await expect(service.verifyLoginChallenge(first, { totpCode: '123456' })).resolves.toEqual({
      userId: 'user-1',
      authMethod: 'password',
    });
    expect(values.get('auth:mfa:failures:user-1')).toBe(1);
  });
});

describe('second-factor step-up', () => {
  it('checks at most five of 120 parallel wrong recovery codes, without a bcrypt comparison', async () => {
    const { cache } = memoryCache();
    const { db } = recoveryCodeTable();
    const service = new MfaService(db as never, cache, crypto as never);
    vi.spyOn(service, 'requiresLocalMfa').mockResolvedValue(true);
    const codes = await service.regenerateRecoveryCodes('user-1');
    const wrong = codes.includes('ABCDEF0123') ? 'ABCDEF0124' : 'ABCDEF0123';
    const useRecoveryCode = vi.spyOn(
      service as never as { useRecoveryCode: () => Promise<boolean> },
      'useRecoveryCode'
    );
    const compare = vi.spyOn(passwordHashPool, 'compare');

    const results = await Promise.allSettled(
      Array.from({ length: 120 }, () => service.verifyStepUpCode('user-1', 'session-1', { recoveryCode: wrong }))
    );

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    expect(
      results.filter((result) => result.status === 'rejected' && result.reason?.code === 'MFA_STEP_UP_LOCKED')
    ).toHaveLength(115);
    expect(useRecoveryCode).toHaveBeenCalledTimes(5);
    expect(compare).not.toHaveBeenCalled();
  });

  it("keeps an account's step-up lock when another account proves its own factor", async () => {
    const { cache } = memoryCache();
    const service = new MfaService({} as never, cache, crypto as never);
    vi.spyOn(service, 'verifyTotp').mockImplementation(async (userId) => userId === 'user-b');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(service.verifyStepUpCode('user-a', 'session-1', { totpCode: '000000' })).resolves.toBe(false);
    }
    await expect(service.verifyStepUpCode('user-b', 'session-2', { totpCode: '123456' })).resolves.toBe(true);
    await expect(service.verifyStepUpCode('user-a', 'session-1', { totpCode: '000000' })).rejects.toMatchObject({
      statusCode: 429,
      code: 'MFA_STEP_UP_LOCKED',
    });
  });

  it('accepts a recovery code generated now and one stored as a bcrypt hash before, each once', async () => {
    const { cache } = memoryCache();
    const { db, rows } = recoveryCodeTable();
    const service = new MfaService(db as never, cache, crypto as never);
    const [code] = await service.regenerateRecoveryCodes('user-1');
    expect(rows[0]!.codeHash).toMatch(/^hmac-sha256:/);

    await expect(service.verifyStepUpCode('user-1', 'session-1', { recoveryCode: code!.toLowerCase() })).resolves.toBe(
      true
    );

    rows.length = 0;
    rows.push({ id: 'legacy', userId: 'user-1', codeHash: bcrypt.hashSync('0A1B2C3D4E', 4), usedAt: null });
    await expect(service.verifyStepUpCode('user-1', 'session-1', { recoveryCode: '0A1B2C3D4E' })).resolves.toBe(true);
    await expect(service.verifyStepUpCode('user-1', 'session-1', { recoveryCode: '0A1B2C3D4E' })).resolves.toBe(false);
  });
});

describe('known devices and new factors', () => {
  it('ends the known-device cookies issued before an authenticator app is added', async () => {
    const { cache } = memoryCache();
    const pending = { encryptedSecret: { encryptedKey: 'key', encryptedDek: 'dek' } };
    await cache.set('mfa:totp:setup:user-1', pending);
    const db = { insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }) };
    const service = new MfaService(db as never, cache, { ...crypto, decryptString: () => 'secret' } as never);
    vi.spyOn(service as never as { isValidTotp: () => boolean }, 'isValidTotp').mockReturnValue(true);
    vi.spyOn(service, 'regenerateRecoveryCodes').mockResolvedValue(['CODE']);
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    const earlier = knownDeviceToken('user-1', await getKnownDeviceEpoch(cache, 'user-1'), expiresAt);
    const epochOf = (userId: string) => getKnownDeviceEpoch(cache, userId);
    expect(await verifyKnownDeviceToken(earlier, epochOf)).toMatchObject({ userId: 'user-1' });

    await service.confirmTotpSetup('user-1', '123456');

    expect(await verifyKnownDeviceToken(earlier, epochOf)).toBeUndefined();
    const later = knownDeviceToken('user-1', await getKnownDeviceEpoch(cache, 'user-1'), expiresAt);
    expect(await verifyKnownDeviceToken(later, epochOf)).toMatchObject({ userId: 'user-1' });
  });
});
