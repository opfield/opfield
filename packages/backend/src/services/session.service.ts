import { timingSafeEqual } from 'node:crypto';
import { nanoid } from 'nanoid';
import { injectable } from 'tsyringe';
import { bumpKnownDeviceEpoch } from '@/modules/auth/known-device-epoch.js';
import { getEnvironmentSettingsSnapshot } from '@/modules/settings/environment-settings.service.js';
import type { AuthMethod, PublicSession, SessionData, User } from '@/types.js';
import type { CacheService } from './cache.service.js';
import {
  isSessionHandle,
  LEGACY_SESSION_PREFIX,
  legacySessionIdFromKey,
  legacySessionKey,
  openSessionReference,
  sealSessionReference,
  sessionHandle,
  sessionKeyForHandle,
} from './session-keys.js';

const USER_SESSIONS_PREFIX = 'user_sessions:';
const LEGACY_KEYS_CHECK_INTERVAL_MS = 60_000;

/** When a session created at `createdAt` must end under the absolute lifetime setting (null: no such limit). */
function absoluteDeadline(createdAt: number, absoluteLifetimeSeconds: number | null): number {
  return absoluteLifetimeSeconds ? createdAt + absoluteLifetimeSeconds * 1000 : Number.POSITIVE_INFINITY;
}

function remainingSeconds(expiresAt: number): number {
  return Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
}

/** Sessions stored by earlier releases may still carry the IdP tokens of the sign-in; they are not written back. */
function withoutLegacyIdpTokens(session: SessionData): SessionData {
  const {
    accessToken: _accessToken,
    refreshToken: _refreshToken,
    ...stored
  } = session as SessionData & { accessToken?: unknown; refreshToken?: unknown };
  return stored;
}

/**
 * Sessions in the key-value store. Callers name a session by its cookie value; the store and the per-user sets
 * know it only by its handle (see `session-keys.ts`). A session stored by an earlier release under its cookie value
 * is moved to its handle the first time it is read, by the boot sweep, or when a per-user set that lists it is read.
 * While an update may still roll back (keepLegacySessionKeysUntil), it is copied instead: the earlier release finds
 * its key and set member again after a rollback, and they go once the update has settled.
 */
@injectable()
export class SessionService {
  private legacyKeysKept = false;
  private legacyKeysTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly cache: CacheService) {}

  /**
   * Keeps the keys of sessions an earlier release stored (copying them to their handles) until `settled` answers
   * true, checked every minute; then the copies left behind are removed. An update that rolls back runs the earlier
   * release again, which reads only those keys: its users stay signed in.
   */
  keepLegacySessionKeysUntil(
    settled: () => Promise<boolean>,
    intervalMs: number = LEGACY_KEYS_CHECK_INTERVAL_MS
  ): void {
    this.legacyKeysKept = true;
    if (this.legacyKeysTimer) clearInterval(this.legacyKeysTimer);
    let checking = false;
    const check = async () => {
      if (checking || !this.legacyKeysKept) return;
      checking = true;
      try {
        if (!(await settled())) return;
        this.legacyKeysKept = false;
        if (this.legacyKeysTimer) clearInterval(this.legacyKeysTimer);
        this.legacyKeysTimer = null;
        await this.migrateLegacySessions();
      } catch {
        // Checked again at the next interval; the keys stay meanwhile.
      } finally {
        checking = false;
      }
    };
    this.legacyKeysTimer = setInterval(() => void check(), intervalMs);
    this.legacyKeysTimer.unref?.();
  }

  /** Whether sessions of an earlier release are copied (the update may still roll back) rather than moved. */
  keepsLegacySessionKeys(): boolean {
    return this.legacyKeysKept;
  }

  async createSession(
    user: User,
    metadata: {
      authMethod?: AuthMethod;
      ipAddress?: string;
      userAgent?: string;
      mfaSatisfiedAt?: number;
      oidcSecondFactorUnproven?: boolean;
      purpose?: 'user' | 'setup' | 'impersonation';
      setupSessionId?: string;
      impersonation?: SessionData['impersonation'];
      expiresAt?: number;
    } = {}
  ): Promise<{ sessionId: string; expiresAt: number }> {
    const settings = getEnvironmentSettingsSnapshot().sessions;
    const sessionId = nanoid(32);
    const handle = sessionHandle(sessionId);
    const createdAt = Date.now();
    const expiresAt = Math.min(
      metadata.expiresAt ?? Number.POSITIVE_INFINITY,
      createdAt + settings.expirySeconds * 1000,
      absoluteDeadline(createdAt, settings.absoluteLifetimeSeconds)
    );

    const sessionData: SessionData = {
      userId: user.id,
      user,
      publicId: nanoid(18),
      authMethod: metadata.authMethod ?? user.authMethod ?? 'oidc',
      createdAt,
      lastSeenAt: createdAt,
      ipAddress: metadata.ipAddress,
      userAgent: metadata.userAgent,
      mfaSatisfiedAt: metadata.mfaSatisfiedAt,
      ...(metadata.oidcSecondFactorUnproven ? { oidcSecondFactorUnproven: true } : {}),
      purpose: metadata.purpose ?? 'user',
      setupSessionId: metadata.setupSessionId,
      impersonation: metadata.impersonation,
      expiresAt,
    };

    await this.cache.set(sessionKeyForHandle(handle), sessionData, remainingSeconds(expiresAt));

    if (sessionData.purpose !== 'impersonation') {
      await this.cache.sadd(`${USER_SESSIONS_PREFIX}${user.id}`, handle);
      await this.cache.expire(`${USER_SESSIONS_PREFIX}${user.id}`, settings.expirySeconds + 86400);
    }

    return { sessionId, expiresAt };
  }

  async createImpersonationSession(
    actor: User,
    subject: User,
    originalSessionId: string,
    metadata: { ipAddress?: string; userAgent?: string } = {}
  ): Promise<{ sessionId: string; expiresAt: number }> {
    const originalSession = await this.getSession(originalSessionId);
    const originalUserId = originalSession?.userId ?? originalSession?.user?.id;
    if (
      !originalSession ||
      (originalSession.purpose !== undefined && originalSession.purpose !== 'user') ||
      originalUserId !== actor.id
    ) {
      throw new Error('Original administrator session is invalid');
    }

    return this.createSession(subject, {
      authMethod: originalSession.authMethod ?? actor.authMethod,
      ipAddress: metadata.ipAddress,
      userAgent: metadata.userAgent,
      purpose: 'impersonation',
      impersonation: {
        actorUserId: actor.id,
        // The administrator's cookie value, kept so stopping the impersonation can return to it.
        originalSessionId: sealSessionReference(originalSessionId),
      },
      expiresAt: originalSession.expiresAt,
    });
  }

  async getOriginalSessionForImpersonation(
    session: SessionData
  ): Promise<{ sessionId: string; session: SessionData } | null> {
    if (session.purpose !== 'impersonation' || !session.impersonation) return null;

    const { actorUserId } = session.impersonation;
    const originalSessionId = openSessionReference(session.impersonation.originalSessionId);
    if (!originalSessionId) return null;
    const originalSession = await this.getSession(originalSessionId);
    const originalUserId = originalSession?.userId ?? originalSession?.user?.id;
    if (
      !originalSession ||
      (originalSession.purpose !== undefined && originalSession.purpose !== 'user') ||
      originalUserId !== actorUserId
    ) {
      return null;
    }

    return { sessionId: originalSessionId, session: originalSession };
  }

  async getSession(sessionId: string): Promise<SessionData | null> {
    return this.readSession(sessionHandle(sessionId), sessionId);
  }

  async updateSession(sessionId: string, updates: Partial<SessionData>): Promise<void> {
    await this.updateByHandle(sessionHandle(sessionId), updates, sessionId);
  }

  /**
   * Moves (or, while the update may roll back, copies) every session an earlier release stored under its cookie
   * value to its handle. Run at start and once the update has settled; a session missed here (written by an older
   * app still running during the update) moves when it is next read.
   */
  async migrateLegacySessions(): Promise<number> {
    const keys = await this.cache.scanKeys(`${LEGACY_SESSION_PREFIX}*`);
    let moved = 0;
    for (const key of keys) {
      const sessionId = legacySessionIdFromKey(key);
      if (sessionId && (await this.moveLegacySession(sessionId))) moved += 1;
    }
    return moved;
  }

  async setUserSessionsMfaGraceExpiresAt(userId: string, mfaGraceExpiresAt: number): Promise<void> {
    await this.updateUserSessions(userId, { mfaGraceExpiresAt });
  }

  async clearUserSessionsMfaGraceExpiresAt(userId: string): Promise<void> {
    await this.updateUserSessions(userId, { mfaGraceExpiresAt: undefined });
  }

  async ensureCsrfToken(sessionId: string, session?: SessionData | null): Promise<string | null> {
    const resolved = session ?? (await this.getSession(sessionId));
    if (!resolved) return null;
    if (resolved.csrfToken) return resolved.csrfToken;

    const csrfToken = nanoid(32);
    await this.updateSession(sessionId, { csrfToken });
    return csrfToken;
  }

  async validateCsrfToken(
    sessionId: string,
    token: string | undefined,
    session?: SessionData | null
  ): Promise<boolean> {
    if (!token) return false;
    const csrfToken = await this.ensureCsrfToken(sessionId, session);
    if (!csrfToken) return false;

    const expected = Buffer.from(csrfToken);
    const received = Buffer.from(token);
    return expected.length === received.length && timingSafeEqual(expected, received);
  }

  async refreshSession(sessionId: string, session?: SessionData | null): Promise<boolean> {
    const resolved = session ?? (await this.getSession(sessionId));
    if (!resolved || (resolved.purpose !== undefined && resolved.purpose !== 'user')) return false;

    const settings = getEnvironmentSettingsSnapshot().sessions;
    const halfTtl = (settings.expirySeconds * 1000) / 2;
    const remaining = resolved.expiresAt - Date.now();

    if (remaining > halfTtl) return false;

    // Never past the absolute lifetime counted from sign-in, when one is set.
    const newExpiresAt = Math.min(
      Date.now() + settings.expirySeconds * 1000,
      absoluteDeadline(resolved.createdAt, settings.absoluteLifetimeSeconds)
    );
    if (newExpiresAt <= resolved.expiresAt) return false;

    // Re-read so a concurrent change (a new CSRF token) is not overwritten by the snapshot the request started with.
    const current = await this.getSession(sessionId);
    if (!current) return false;
    const refreshed = await this.writeSession(
      sessionHandle(sessionId),
      { ...current, expiresAt: newExpiresAt },
      remainingSeconds(newExpiresAt)
    );
    if (!refreshed) return false;
    // The id set must outlive every session it lists, or "revoke all" could no longer find a renewed session.
    await this.cache.expire(`${USER_SESSIONS_PREFIX}${current.userId}`, settings.expirySeconds + 86400);

    return true;
  }

  async touchSession(sessionId: string, session?: SessionData | null): Promise<void> {
    const resolved = session ?? (await this.getSession(sessionId));
    if (!resolved || Date.now() - (resolved.lastSeenAt ?? resolved.createdAt) < 60_000) return;
    await this.updateSession(sessionId, { lastSeenAt: Date.now() });
  }

  async destroySession(sessionId: string): Promise<void> {
    // A legacy record not read since the update goes too.
    await this.destroyByHandle(sessionHandle(sessionId), sessionId);
  }

  async destroyAllUserSessions(userId: string): Promise<void> {
    // A security reset: known-device cookies of the account stop counting too.
    await bumpKnownDeviceEpoch(this.cache, userId);
    const members = await this.cache.smembers(`${USER_SESSIONS_PREFIX}${userId}`);

    for (const member of members) {
      if (isSessionHandle(member)) {
        await this.deleteLegacyCopy(await this.cache.get<SessionData>(sessionKeyForHandle(member)));
        await this.cache.delete(sessionKeyForHandle(member));
      } else {
        await this.cache.delete(legacySessionKey(member));
        await this.cache.delete(sessionKeyForHandle(sessionHandle(member)));
      }
    }

    await this.cache.delete(`${USER_SESSIONS_PREFIX}${userId}`);
  }

  async getUserSessions(userId: string): Promise<SessionData[]> {
    return (await this.userSessionEntries(userId)).map((entry) => entry.session);
  }

  async listPublicUserSessions(userId: string, currentSessionId: string): Promise<PublicSession[]> {
    const sessions = await this.getUserSessions(userId);
    const currentSession = await this.getSession(currentSessionId);
    const currentPublicId = currentSession?.publicId;
    return sessions
      .filter((session) => Boolean(session.publicId) && (session.purpose === undefined || session.purpose === 'user'))
      .map((session) => ({
        id: session.publicId!,
        authMethod: session.authMethod ?? session.user?.authMethod ?? 'oidc',
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt ?? session.createdAt,
        expiresAt: session.expiresAt,
        ipAddress: session.ipAddress ?? null,
        userAgent: session.userAgent ?? null,
        mfaSatisfiedAt: session.mfaSatisfiedAt ?? null,
        isCurrent: session.publicId === currentPublicId,
      }));
  }

  async revokeUserSessionByPublicId(
    userId: string,
    publicId: string,
    options: { excludeSessionId?: string } = {}
  ): Promise<boolean> {
    const excluded = options.excludeSessionId ? sessionHandle(options.excludeSessionId) : null;
    for (const { handle, session } of await this.userSessionEntries(userId)) {
      if (handle === excluded || session.publicId !== publicId) continue;
      await this.destroyByHandle(handle);
      return true;
    }
    return false;
  }

  async revokeOtherUserSessions(userId: string, currentSessionId: string): Promise<number> {
    await bumpKnownDeviceEpoch(this.cache, userId);
    const current = sessionHandle(currentSessionId);
    let revoked = 0;
    for (const handle of await this.userSessionHandles(userId)) {
      if (handle === current) continue;
      await this.destroyByHandle(handle);
      revoked += 1;
    }
    return revoked;
  }

  async validateSession(sessionId: string): Promise<User | null> {
    const session = await this.getSession(sessionId);
    return session?.user || null;
  }

  async destroySetupSessions(userId: string, setupSessionId?: string): Promise<void> {
    for (const { handle, session } of await this.userSessionEntries(userId)) {
      if (session.purpose !== 'setup') continue;
      if (setupSessionId && session.setupSessionId !== setupSessionId) continue;
      await this.destroyByHandle(handle);
    }
  }

  /**
   * Reads a session by its handle. With the cookie value, a record an earlier release stored under it is moved to
   * the handle first, so the session survives the update.
   */
  private async readSession(handle: string, legacySessionId?: string): Promise<SessionData | null> {
    let session = await this.cache.get<SessionData>(sessionKeyForHandle(handle));
    if (!session && legacySessionId && (await this.moveLegacySession(legacySessionId))) {
      session = await this.cache.get<SessionData>(sessionKeyForHandle(handle));
    }

    if (!session) return null;

    // The absolute lifetime counts from sign-in and also ends sessions created before it was set.
    const now = Date.now();
    const absoluteLifetimeSeconds = getEnvironmentSettingsSnapshot().sessions.absoluteLifetimeSeconds;
    if (session.expiresAt < now || absoluteDeadline(session.createdAt, absoluteLifetimeSeconds) <= now) {
      await this.destroyByHandle(handle, legacySessionId);
      return null;
    }

    // Sessions created before browser-session management was introduced do not
    // have a public identifier. Keep an authenticated browser visible rather
    // than silently filtering it from /me/sessions until it expires.
    if (!session.publicId) {
      session.publicId = nanoid(18);
      session.authMethod ??= session.user?.authMethod ?? 'oidc';
      await this.writeSession(handle, session);
    }

    return session;
  }

  private async updateByHandle(handle: string, updates: Partial<SessionData>, legacySessionId?: string) {
    const session = await this.readSession(handle, legacySessionId);
    if (!session) return;

    await this.writeSession(handle, { ...session, ...updates });
  }

  /**
   * Rewrites a session only while it still exists (one atomic Redis step): a request that read the session before a
   * logout or revocation deleted it cannot bring it back. Without `ttlSeconds` the stored key keeps its TTL.
   */
  private async writeSession(handle: string, session: SessionData, ttlSeconds?: number): Promise<boolean> {
    return this.cache.setIfExists(sessionKeyForHandle(handle), withoutLegacyIdpTokens(session), ttlSeconds);
  }

  private async destroyByHandle(handle: string, legacySessionId?: string): Promise<void> {
    const key = sessionKeyForHandle(handle);
    const session =
      (await this.cache.get<SessionData>(key)) ??
      (legacySessionId ? await this.cache.get<SessionData>(legacySessionKey(legacySessionId)) : null);

    if (session) {
      await this.cache.srem(`${USER_SESSIONS_PREFIX}${session.userId}`, handle);
      if (legacySessionId) await this.cache.srem(`${USER_SESSIONS_PREFIX}${session.userId}`, legacySessionId);
    }

    await this.deleteLegacyCopy(session);
    await this.cache.delete(key);
    if (legacySessionId) await this.cache.delete(legacySessionKey(legacySessionId));
  }

  /** Ends the record an earlier release keeps for a session copied from it, so a rollback does not bring it back. */
  private async deleteLegacyCopy(session: SessionData | null): Promise<void> {
    if (!session?.legacySessionRef) return;
    const sessionId = openSessionReference(session.legacySessionRef);
    if (!sessionId || sessionId === session.legacySessionRef) return;
    await this.cache.delete(legacySessionKey(sessionId));
    if (session.userId) await this.cache.srem(`${USER_SESSIONS_PREFIX}${session.userId}`, sessionId);
  }

  /**
   * Moves a session stored under its cookie value to its handle (an atomic rename that keeps the expiry) and lists
   * the handle in its user's set in place of the cookie value. While the update may roll back, the record and the set
   * member stay and the handle gets a copy that refers to them. A record already copied is removed in favour of its
   * copy, which may have changed since. False when there is no such record.
   */
  private async moveLegacySession(sessionId: string): Promise<boolean> {
    const handle = sessionHandle(sessionId);
    const legacyKey = legacySessionKey(sessionId);
    const target = sessionKeyForHandle(handle);
    const keep = this.legacyKeysKept;
    let session: SessionData | null;
    if (keep) {
      const legacy = await this.cache.get<SessionData>(legacyKey);
      if (!legacy) return false;
      const ttl = await this.cache.ttl(legacyKey);
      if (ttl === -2) return false;
      session = { ...withoutLegacyIdpTokens(legacy), legacySessionRef: sealSessionReference(sessionId) };
      const ttlSeconds = ttl > 0 ? ttl : remainingSeconds(legacy.expiresAt);
      if (!(await this.cache.setIfAbsent(target, session, ttlSeconds))) {
        session = await this.cache.get<SessionData>(target);
      }
    } else if (await this.cache.exists(target)) {
      session = await this.cache.get<SessionData>(target);
      await this.cache.delete(legacyKey);
    } else {
      if (!(await this.cache.rename(legacyKey, target))) return false;
      session = await this.cache.get<SessionData>(target);
    }
    if (session?.userId && session.purpose !== 'impersonation') {
      const setKey = `${USER_SESSIONS_PREFIX}${session.userId}`;
      await this.cache.sadd(setKey, handle);
      // A set that had expired comes back without an expiry: it lives as long as the sessions it lists.
      if ((await this.cache.ttl(setKey)) === -1) {
        await this.cache.expire(setKey, getEnvironmentSettingsSnapshot().sessions.expirySeconds + 86400);
      }
    }
    if (session?.userId && !keep) await this.cache.srem(`${USER_SESSIONS_PREFIX}${session.userId}`, sessionId);
    return true;
  }

  /** The handles a user's set lists; cookie values listed by an earlier release are moved to handles. */
  private async userSessionHandles(userId: string): Promise<string[]> {
    const members = await this.cache.smembers(`${USER_SESSIONS_PREFIX}${userId}`);
    const handles: string[] = [];
    for (const member of members) {
      if (isSessionHandle(member)) {
        handles.push(member);
        continue;
      }
      const moved = await this.moveLegacySession(member);
      // A cookie value whose record is gone (expired) is no longer listed; while the update may roll back, one with
      // a record stays listed for the earlier release.
      if (!moved || !this.legacyKeysKept) await this.cache.srem(`${USER_SESSIONS_PREFIX}${userId}`, member);
      handles.push(sessionHandle(member));
    }
    return [...new Set(handles)];
  }

  private async userSessionEntries(userId: string): Promise<Array<{ handle: string; session: SessionData }>> {
    const entries: Array<{ handle: string; session: SessionData }> = [];
    const expired: string[] = [];

    for (const handle of await this.userSessionHandles(userId)) {
      const session = await this.readSession(handle);
      if (session) {
        entries.push({ handle, session });
      } else {
        expired.push(handle);
      }
    }
    // Handles of sessions that expired stay in the set (it lives as long as the newest session): drop them here.
    if (expired.length > 0) await this.cache.srem(`${USER_SESSIONS_PREFIX}${userId}`, ...expired).catch(() => 0);

    return entries;
  }

  private async updateUserSessions(userId: string, updates: Partial<SessionData>): Promise<void> {
    const handles = await this.userSessionHandles(userId);
    await Promise.all(handles.map((handle) => this.updateByHandle(handle, updates)));
  }
}
