import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import {
  DEFAULT_ENVIRONMENT_SETTINGS,
  EnvironmentSettingsService,
} from '@/modules/settings/environment-settings.service.js';
import type { SessionData, User } from '@/types.js';
import { SessionService } from './session.service.js';
import { sessionHandle, sessionStorageKey } from './session-keys.js';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'http://localhost/db';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.PKI_MASTER_KEY = '0000000000000000000000000000000000000000000000000000000000000000';

class MemoryCache {
  readonly values = new Map<string, unknown>();
  readonly ttls = new Map<string, number>();
  readonly sets = new Map<string, Set<string>>();
  /** Runs right after a read, like a concurrent request between this read and the write that follows it. */
  afterGet: ((key: string) => Promise<void>) | null = null;

  async get<T>(key: string): Promise<T | null> {
    const value = (this.values.get(key) as T | undefined) ?? null;
    await this.afterGet?.(key);
    return value;
  }

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    this.values.set(key, structuredClone(value));
    if (ttlSeconds) this.ttls.set(key, ttlSeconds);
  }

  async setIfAbsent(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
    if (this.values.has(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async exists(key: string): Promise<boolean> {
    return this.values.has(key);
  }

  async setIfExists(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    if (!this.values.has(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.values.get(key) ?? 0) + 1;
    this.values.set(key, next);
    return next;
  }

  async smembers(key: string): Promise<string[]> {
    return [...(this.sets.get(key) ?? [])];
  }

  async sadd(key: string, member: string): Promise<void> {
    const values = this.sets.get(key) ?? new Set<string>();
    values.add(member);
    this.sets.set(key, values);
  }

  async expire(): Promise<void> {}

  async ttl(key: string): Promise<number> {
    if (!this.values.has(key) && !this.sets.has(key)) return -2;
    return this.ttls.get(key) ?? -1;
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    let removed = 0;
    for (const member of members) if (this.sets.get(key)?.delete(member)) removed += 1;
    return removed;
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
    this.ttls.delete(key);
    this.sets.delete(key);
  }

  async rename(from: string, to: string): Promise<boolean> {
    if (!this.values.has(from)) return false;
    this.values.set(to, this.values.get(from));
    this.values.delete(from);
    const ttl = this.ttls.get(from);
    this.ttls.delete(from);
    if (ttl !== undefined) this.ttls.set(to, ttl);
    return true;
  }

  async scanKeys(pattern: string): Promise<string[]> {
    const prefix = pattern.replace(/\*$/, '');
    return [...this.values.keys()].filter((key) => key.startsWith(prefix));
  }
}

const key = (sessionId: string) => sessionStorageKey(sessionId);

function useSessionSettings(sessions: { expirySeconds?: number; absoluteLifetimeSeconds?: number | null }) {
  const snapshot = {
    ...DEFAULT_ENVIRONMENT_SETTINGS,
    sessions: { ...DEFAULT_ENVIRONMENT_SETTINGS.sessions, ...sessions },
  };
  container.registerInstance(EnvironmentSettingsService, {
    getSnapshot: () => structuredClone(snapshot),
  } as unknown as EnvironmentSettingsService);
}

afterEach(() => {
  container.reset();
});

describe('SessionService', () => {
  it('sets and clears the MFA grace deadline on every active user session', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    const expiresAt = Date.now() + 60_000;
    const firstSessionId = 'browser-session-1';
    const secondSessionId = 'browser-session-2';
    const userId = 'user-1';
    const firstSession = {
      userId,
      user: { id: userId },
      createdAt: Date.now() - 60_000,
      expiresAt,
    } as SessionData;
    const secondSession = {
      userId,
      user: { id: userId },
      createdAt: Date.now() - 30_000,
      expiresAt,
    } as SessionData;
    cache.values.set(`session:${firstSessionId}`, firstSession);
    cache.values.set(`session:${secondSessionId}`, secondSession);
    cache.sets.set(`user_sessions:${userId}`, new Set([firstSessionId, secondSessionId]));

    await service.setUserSessionsMfaGraceExpiresAt(userId, 1_700_000_000_000);

    await expect(service.getSession(firstSessionId)).resolves.toMatchObject({
      mfaGraceExpiresAt: 1_700_000_000_000,
    });
    await expect(service.getSession(secondSessionId)).resolves.toMatchObject({
      mfaGraceExpiresAt: 1_700_000_000_000,
    });

    await service.clearUserSessionsMfaGraceExpiresAt(userId);

    expect((await service.getSession(firstSessionId))?.mfaGraceExpiresAt).toBeUndefined();
    expect((await service.getSession(secondSessionId))?.mfaGraceExpiresAt).toBeUndefined();
  });

  it('upgrades a legacy session without a cached user so it stays visible and revocable', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    const user: User = {
      id: 'user-1',
      oidcSubject: 'oidc-user-1',
      authMethod: 'oidc',
      email: 'user@example.com',
      name: 'OIDC User',
      avatarUrl: null,
      groupId: 'group-1',
      groupName: 'viewer',
      scopes: [],
      isBlocked: false,
    };
    const sessionId = 'legacy-oidc-session';
    const legacySession = {
      userId: user.id,
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      createdAt: Date.now() - 60_000,
      expiresAt: Date.now() + 60_000,
    } as unknown as SessionData;
    cache.values.set(`session:${sessionId}`, legacySession);
    cache.sets.set(`user_sessions:${user.id}`, new Set([sessionId]));

    const sessions = await service.listPublicUserSessions(user.id, sessionId);

    expect(sessions).toEqual([
      expect.objectContaining({
        authMethod: 'oidc',
        isCurrent: true,
        id: expect.any(String),
      }),
    ]);
    expect((await cache.get<SessionData>(key(sessionId)))?.publicId).toEqual(sessions[0].id);
    expect(cache.values.has(`session:${sessionId}`)).toBe(false);
    expect(cache.sets.get(`user_sessions:${user.id}`)).toEqual(new Set([sessionHandle(sessionId)]));
  });

  it('keeps impersonation sessions outside target session listing and bulk revocation', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    const actor = {
      id: 'actor-1',
      oidcSubject: 'actor',
      authMethod: 'oidc',
      email: 'actor@example.com',
      name: 'Actor',
      avatarUrl: null,
      groupId: 'system-admin',
      groupName: 'system-admin',
      scopes: ['admin:users:impersonate'],
      isBlocked: false,
    } satisfies User;
    const subject = {
      ...actor,
      id: 'subject-1',
      oidcSubject: 'subject',
      email: 'subject@example.com',
      name: 'Subject',
      groupId: 'viewer',
      groupName: 'viewer',
      scopes: ['nodes:details'],
    } satisfies User;
    const originalSessionId = 'actor-session';
    cache.values.set(`session:${originalSessionId}`, {
      userId: actor.id,
      user: actor,
      publicId: 'actor-public-session',
      purpose: 'user',
      authMethod: 'oidc',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    } satisfies SessionData);
    cache.sets.set(`user_sessions:${actor.id}`, new Set([originalSessionId]));

    const created = await service.createImpersonationSession(actor, subject, originalSessionId);

    expect(cache.sets.get(`user_sessions:${subject.id}`)).toBeUndefined();
    await expect(service.listPublicUserSessions(subject.id, created.sessionId)).resolves.toEqual([]);

    await service.destroyAllUserSessions(subject.id);

    await expect(service.getSession(created.sessionId)).resolves.toMatchObject({
      purpose: 'impersonation',
      userId: subject.id,
      impersonation: { actorUserId: actor.id, originalSessionId: expect.stringMatching(/^sealed:v1:/) },
    });
    await expect(service.getSession(originalSessionId)).resolves.toBeTruthy();
    const impersonating = await service.getSession(created.sessionId);
    await expect(service.getOriginalSessionForImpersonation(impersonating!)).resolves.toMatchObject({
      sessionId: originalSessionId,
      session: { userId: actor.id },
    });
  });
});

describe('SessionService writes after a revocation (R1-01)', () => {
  const user = { id: 'user-1' } as User;

  function storedSession(overrides: Partial<SessionData> = {}): SessionData {
    return {
      userId: user.id,
      user,
      publicId: 'public-1',
      purpose: 'user',
      createdAt: Date.now() - 60_000,
      lastSeenAt: Date.now() - 120_000,
      expiresAt: Date.now() + 60_000,
      ...overrides,
    };
  }

  it('does not bring back a session that was revoked between its read and the update', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set(key('s1'), storedSession());
    cache.sets.set('user_sessions:user-1', new Set([sessionHandle('s1')]));
    let revoked = false;
    cache.afterGet = async (readKey) => {
      if (readKey !== key('s1') || revoked) return;
      revoked = true;
      await service.destroyAllUserSessions(user.id);
    };

    await service.updateSession('s1', { ipAddress: '203.0.113.7' });

    expect(revoked).toBe(true);
    expect(cache.values.has(key('s1'))).toBe(false);
  });

  it('does not renew a session that was revoked while the renewal was decided', async () => {
    useSessionSettings({ expirySeconds: 3_600 });
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    const stale = storedSession({ expiresAt: Date.now() + 60_000 });

    await expect(service.refreshSession('s1', stale)).resolves.toBe(false);
    await service.touchSession('s1', stale);

    expect(cache.values.has(key('s1'))).toBe(false);
  });

  it('renews a live session with a fresh expiry from the stored copy, not the request snapshot', async () => {
    useSessionSettings({ expirySeconds: 3_600 });
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set(key('s1'), storedSession({ csrfToken: 'fresh-csrf' }));

    await expect(service.refreshSession('s1', storedSession())).resolves.toBe(true);

    const renewed = cache.values.get(key('s1')) as SessionData;
    expect(renewed.expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
    expect(renewed.csrfToken).toBe('fresh-csrf');
    expect(cache.ttls.get(key('s1'))).toBeGreaterThan(3_500);
  });

  it('loads a session stored with IdP tokens and drops them when it is written back', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set(key('s1'), { ...storedSession(), accessToken: 'idp-access', refreshToken: 'idp-refresh' });

    await expect(service.getSession('s1')).resolves.toMatchObject({ userId: user.id });
    await service.updateSession('s1', { lastSeenAt: Date.now() });

    expect(cache.values.get(key('s1'))).not.toHaveProperty('accessToken');
    expect(cache.values.get(key('s1'))).not.toHaveProperty('refreshToken');
  });

  it('stores no IdP tokens in a new session', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);

    const { sessionId } = await service.createSession(user, { authMethod: 'oidc' });

    const stored = cache.values.get(key(sessionId)) as Record<string, unknown>;
    expect(stored).toMatchObject({ userId: user.id, authMethod: 'oidc' });
    expect(stored).not.toHaveProperty('accessToken');
    expect(stored).not.toHaveProperty('refreshToken');
  });
});

describe('SessionService absolute lifetime (R1-12)', () => {
  const user = { id: 'user-1' } as User;

  it('ends a session at its absolute lifetime from sign-in, however recently it was renewed', async () => {
    useSessionSettings({ expirySeconds: 86_400, absoluteLifetimeSeconds: 3_600 });
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set(key('s1'), {
      userId: user.id,
      user,
      publicId: 'public-1',
      createdAt: Date.now() - 3_601_000,
      expiresAt: Date.now() + 86_000_000,
    } satisfies SessionData);
    cache.sets.set('user_sessions:user-1', new Set(['s1']));

    await expect(service.getSession('s1')).resolves.toBeNull();
    expect(cache.values.has(key('s1'))).toBe(false);
  });

  it('caps a new session and its renewals at the absolute lifetime', async () => {
    useSessionSettings({ expirySeconds: 86_400, absoluteLifetimeSeconds: 7_200 });
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);

    const created = await service.createSession(user);
    expect(created.expiresAt).toBeLessThanOrEqual(Date.now() + 7_200_000);

    const signedInLongAgo: SessionData = {
      userId: user.id,
      user,
      publicId: 'public-1',
      purpose: 'user',
      createdAt: Date.now() - 7_000_000,
      expiresAt: Date.now() + 200_000,
    };
    cache.values.set(key('s2'), signedInLongAgo);
    await expect(service.refreshSession('s2', signedInLongAgo)).resolves.toBe(false);
    expect((cache.values.get(key('s2')) as SessionData).expiresAt).toBe(signedInLongAgo.expiresAt);
  });

  it('keeps sliding sessions without an absolute lifetime (the default)', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set(key('s1'), {
      userId: user.id,
      user,
      publicId: 'public-1',
      createdAt: Date.now() - 400 * 86_400_000,
      expiresAt: Date.now() + 60_000,
    } satisfies SessionData);

    await expect(service.getSession('s1')).resolves.toMatchObject({ userId: user.id });
  });
});

describe('SessionService storage keys', () => {
  const user = { id: 'user-1' } as User;

  function legacySession(overrides: Partial<SessionData> = {}): SessionData {
    return {
      userId: user.id,
      user,
      publicId: 'public-1',
      purpose: 'user',
      createdAt: Date.now() - 60_000,
      expiresAt: Date.now() + 60_000,
      ...overrides,
    };
  }

  it('stores a new session under a key and set member that differ from its cookie value', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);

    const { sessionId } = await service.createSession(user);

    expect([...cache.values.keys()].some((stored) => stored.includes(sessionId))).toBe(false);
    expect(cache.values.has(key(sessionId))).toBe(true);
    expect(cache.sets.get('user_sessions:user-1')).toEqual(new Set([sessionHandle(sessionId)]));
    await expect(service.getSession(sessionId)).resolves.toMatchObject({ userId: user.id });
  });

  it('keeps a session of the previous release signed in and moves it to its new key with its expiry', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set('session:old-cookie', legacySession());
    cache.ttls.set('session:old-cookie', 600);
    cache.sets.set('user_sessions:user-1', new Set(['old-cookie']));

    await expect(service.getSession('old-cookie')).resolves.toMatchObject({ userId: user.id });

    expect(cache.values.has('session:old-cookie')).toBe(false);
    expect(cache.values.has(key('old-cookie'))).toBe(true);
    expect(cache.ttls.get(key('old-cookie'))).toBe(600);
    expect(cache.sets.get('user_sessions:user-1')).toEqual(new Set([sessionHandle('old-cookie')]));
  });

  it('moves every session of the previous release at start and leaves other keys alone', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set('session:a', legacySession());
    cache.values.set('session:b', legacySession({ publicId: 'public-2' }));
    cache.values.set(key('c'), legacySession({ publicId: 'public-3' }));
    cache.sets.set('user_sessions:user-1', new Set(['a', 'b', sessionHandle('c')]));

    await expect(service.migrateLegacySessions()).resolves.toBe(2);

    expect([...cache.values.keys()].sort()).toEqual([key('a'), key('b'), key('c')].sort());
    expect(cache.sets.get('user_sessions:user-1')).toEqual(
      new Set([sessionHandle('a'), sessionHandle('b'), sessionHandle('c')])
    );
    await expect(service.getUserSessions(user.id)).resolves.toHaveLength(3);
  });

  it('revokes sessions of the previous release listed by their cookie value', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set('session:current', legacySession());
    cache.values.set('session:other', legacySession({ publicId: 'public-2' }));
    cache.sets.set('user_sessions:user-1', new Set(['current', 'other']));

    await expect(service.revokeOtherUserSessions(user.id, 'current')).resolves.toBe(1);

    await expect(service.getSession('other')).resolves.toBeNull();
    await expect(service.getSession('current')).resolves.toMatchObject({ userId: user.id });
  });

  it('ends a session of the previous release on logout before it was ever read', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set('session:old-cookie', legacySession());
    cache.sets.set('user_sessions:user-1', new Set(['old-cookie']));

    await service.destroySession('old-cookie');

    expect(cache.values.size).toBe(0);
    expect(cache.sets.get('user_sessions:user-1')?.size ?? 0).toBe(0);
  });

  it('returns to the administrator session stored before references were sealed', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    cache.values.set('session:admin-cookie', legacySession());

    const original = await service.getOriginalSessionForImpersonation({
      ...legacySession({ userId: 'subject-1', purpose: 'impersonation' }),
      impersonation: { actorUserId: user.id, originalSessionId: 'admin-cookie' },
    });

    expect(original).toMatchObject({ sessionId: 'admin-cookie', session: { userId: user.id } });
  });

  it('does not return to a session named by a reference that was not sealed by this server', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);

    const original = await service.getOriginalSessionForImpersonation({
      ...legacySession({ userId: 'subject-1', purpose: 'impersonation' }),
      impersonation: { actorUserId: user.id, originalSessionId: 'sealed:v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
    });

    expect(original).toBeNull();
  });
});

describe('SessionService while an update may still roll back', () => {
  const user = { id: 'user-1' } as User;

  afterEach(() => {
    vi.useRealTimers();
  });

  function legacySession(overrides: Partial<SessionData> = {}): SessionData {
    return {
      userId: user.id,
      user,
      publicId: 'public-1',
      purpose: 'user',
      createdAt: Date.now() - 60_000,
      expiresAt: Date.now() + 600_000,
      ...overrides,
    };
  }

  function seed(cache: MemoryCache, cookie: string, overrides: Partial<SessionData> = {}) {
    cache.values.set(`session:${cookie}`, legacySession(overrides));
    cache.ttls.set(`session:${cookie}`, 600);
    const members = cache.sets.get('user_sessions:user-1') ?? new Set<string>();
    members.add(cookie);
    cache.sets.set('user_sessions:user-1', members);
  }

  it('keeps the earlier release key and set member, and removes them once the update has settled', async () => {
    vi.useFakeTimers();
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    let settled = false;
    service.keepLegacySessionKeysUntil(async () => settled);
    seed(cache, 'old-cookie');

    await expect(service.getSession('old-cookie')).resolves.toMatchObject({ userId: user.id });
    await service.updateSession('old-cookie', { lastSeenAt: 42 });

    // The earlier release, run again by a rollback, still finds the session where it stored it.
    expect(cache.values.get('session:old-cookie')).toMatchObject({ userId: user.id });
    expect(cache.sets.get('user_sessions:user-1')).toEqual(new Set(['old-cookie', sessionHandle('old-cookie')]));
    expect(cache.values.get(key('old-cookie'))).toMatchObject({ userId: user.id, lastSeenAt: 42 });
    expect(cache.ttls.get(key('old-cookie'))).toBe(600);
    await expect(service.getUserSessions(user.id)).resolves.toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.keepsLegacySessionKeys()).toBe(true);
    expect(cache.values.has('session:old-cookie')).toBe(true);

    settled = true;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(service.keepsLegacySessionKeys()).toBe(false);
    expect(cache.values.has('session:old-cookie')).toBe(false);
    expect(cache.sets.get('user_sessions:user-1')).toEqual(new Set([sessionHandle('old-cookie')]));
    // The copy, changed since, is the one that stays.
    await expect(service.getSession('old-cookie')).resolves.toMatchObject({ userId: user.id, lastSeenAt: 42 });
  });

  it('copies every session of the earlier release at start without removing the originals', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    service.keepLegacySessionKeysUntil(async () => false);
    seed(cache, 'a');
    seed(cache, 'b', { publicId: 'public-2' });

    await expect(service.migrateLegacySessions()).resolves.toBe(2);

    expect([...cache.values.keys()].sort()).toEqual(['session:a', 'session:b', key('a'), key('b')].sort());
    await expect(service.getUserSessions(user.id)).resolves.toHaveLength(2);
    // Read again: nothing is copied twice.
    await expect(service.migrateLegacySessions()).resolves.toBe(2);
    expect(cache.values.size).toBe(4);
  });

  it('ends the earlier release copy when a copied session is revoked, so neither release brings it back', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    service.keepLegacySessionKeysUntil(async () => false);
    seed(cache, 'current');
    seed(cache, 'other', { publicId: 'public-2' });
    await service.getUserSessions(user.id);

    await expect(service.revokeUserSessionByPublicId(user.id, 'public-2')).resolves.toBe(true);

    expect(cache.values.has('session:other')).toBe(false);
    expect(cache.values.has(key('other'))).toBe(false);
    expect(cache.sets.get('user_sessions:user-1')?.has('other')).toBe(false);
    await expect(service.getSession('other')).resolves.toBeNull();
    await expect(service.getSession('current')).resolves.toMatchObject({ userId: user.id });
  });

  it('ends the earlier release copies when every session of a user is revoked', async () => {
    const cache = new MemoryCache();
    const service = new SessionService(cache as never);
    service.keepLegacySessionKeysUntil(async () => false);
    seed(cache, 'one');
    await service.getSession('one');
    // A set that lists only the handle, as after an earlier listing.
    cache.sets.set('user_sessions:user-1', new Set([sessionHandle('one')]));

    await service.destroyAllUserSessions(user.id);

    expect(cache.values.has('session:one')).toBe(false);
    await expect(service.getSession('one')).resolves.toBeNull();
  });
});
