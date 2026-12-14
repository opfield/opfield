import { and, eq, isNull } from 'drizzle-orm';
import { container } from '@/container.js';
import type { DrizzleClient } from '@/db/client.js';
import {
  accessSessions,
  apiTokens,
  inferenceTokens,
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthRefreshTokens,
  users,
} from '@/db/schema/index.js';
import { createChildLogger } from '@/lib/logger.js';
import { scheduleAccessPolicySync } from '@/modules/access-signin/access-policy-sync.js';
import { EventBusService } from '@/services/event-bus.service.js';
import { type CredentialsRevokedEvent, credentialsRevokedChannel } from './credential-epoch.js';
import {
  apiTokenChangedChannel,
  inferenceTokenChangedChannel,
  oauthAuthorizationChangedChannel,
} from './user-resource-events.js';

const logger = createChildLogger('CredentialRevocation');

export interface RevokedCredentials {
  apiTokens: number;
  oauthTokens: number;
  inferenceTokens: number;
  routeSessions: number;
}

/**
 * A security reset of an account (password reset, revoking all its sessions, MFA reset, a block, a sign-in method
 * change): every API token, OAuth grant, inference key and route sign-in session of the account issued so far stops
 * working. The account's credential epoch moves to now, so a credential issued concurrently is refused too, and its
 * open event streams and sockets re-check their credential. Browser sessions are the caller's part
 * (SessionService.destroyAllUserSessions), because a block keeps them for the blocked notice and sign-out.
 */
export async function revokeUserCredentials(
  db: DrizzleClient,
  userId: string,
  now: Date = new Date()
): Promise<RevokedCredentials> {
  await db.update(users).set({ credentialsValidAfter: now }).where(eq(users.id, userId));
  const [deletedApiTokens, , revokedAccess, revokedRefresh, revokedInference, revokedRouteSessions] = await Promise.all(
    [
      db.delete(apiTokens).where(eq(apiTokens.userId, userId)).returning({ id: apiTokens.id }),
      db.delete(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.userId, userId)),
      db
        .update(oauthAccessTokens)
        .set({ revokedAt: now })
        .where(and(eq(oauthAccessTokens.userId, userId), isNull(oauthAccessTokens.revokedAt)))
        .returning({ id: oauthAccessTokens.id }),
      db
        .update(oauthRefreshTokens)
        .set({ revokedAt: now })
        .where(and(eq(oauthRefreshTokens.userId, userId), isNull(oauthRefreshTokens.revokedAt)))
        .returning({ id: oauthRefreshTokens.id }),
      db
        .update(inferenceTokens)
        .set({ revokedAt: now })
        .where(and(eq(inferenceTokens.userId, userId), isNull(inferenceTokens.revokedAt)))
        .returning({ id: inferenceTokens.id }),
      // Visitor sessions on protected routes signed in with this Opfield account.
      db
        .update(accessSessions)
        .set({ revokedAt: now })
        .where(
          and(
            eq(accessSessions.method, 'opfield'),
            eq(accessSessions.subject, userId),
            isNull(accessSessions.revokedAt)
          )
        )
        .returning({ id: accessSessions.id }),
    ]
  );
  if (revokedRouteSessions.length > 0) scheduleAccessPolicySync();

  const revoked: RevokedCredentials = {
    apiTokens: deletedApiTokens.length,
    oauthTokens: revokedAccess.length + revokedRefresh.length,
    inferenceTokens: revokedInference.length,
    routeSessions: revokedRouteSessions.length,
  };
  logger.info('Revoked the credentials of an account', { userId, ...revoked });

  if (container.isRegistered(EventBusService)) {
    const eventBus = container.resolve(EventBusService);
    eventBus.publish(credentialsRevokedChannel(userId), {
      userId,
      at: now.getTime(),
    } satisfies CredentialsRevokedEvent);
    // Open token lists of the account refresh.
    if (revoked.apiTokens > 0) eventBus.publish(apiTokenChangedChannel(userId), { action: 'revoke', userId });
    if (revoked.inferenceTokens > 0) {
      eventBus.publish(inferenceTokenChangedChannel(userId), { action: 'revoke', userId });
    }
    if (revoked.oauthTokens > 0)
      eventBus.publish(oauthAuthorizationChangedChannel(userId), { action: 'revoke', userId });
  }
  return revoked;
}
