import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { container, TOKENS } from '@/container.js';
import type { DrizzleClient } from '@/db/client.js';
import { createChildLogger } from '@/lib/logger.js';
import { getClientIpForContext } from '@/lib/request-ip.js';
import { authenticateBearerToken } from '@/modules/auth/auth.middleware.js';
import { resolveLiveUser } from '@/modules/auth/live-session-user.js';
import { EventBusService } from '@/services/event-bus.service.js';
import { SessionService } from '@/services/session.service.js';
import type { AppEnv } from '@/types.js';
import { credentialsRevokedChannel } from './credential-epoch.js';

const logger = createChildLogger('CredentialWatch');

export const CREDENTIAL_RECHECK_INTERVAL_MS = 30_000;

/** Whether the credential behind an open stream still authenticates its user. */
export type CredentialStillValid = () => Promise<boolean>;

/**
 * Keeps an open stream or socket of `userId` tied to its credential: it is checked again when the account's credentials
 * are revoked (revokeUserCredentials) and every `intervalMs`, and `onRevoked` runs once when it no longer
 * authenticates. A failed check after a revocation counts as revoked; a failed periodic check keeps the stream. Streams
 * of other accounts are not touched. Returns the function that stops watching.
 */
export function watchCredential(
  userId: string,
  stillValid: CredentialStillValid,
  onRevoked: () => void,
  intervalMs = CREDENTIAL_RECHECK_INTERVAL_MS
): () => void {
  let active = true;
  let periodicInFlight = false;

  const revoke = () => {
    if (!active) return;
    stop();
    try {
      onRevoked();
    } catch (error) {
      logger.warn('Closing a stream after its credential was revoked failed', { userId, error });
    }
  };

  const check = async (afterRevocation: boolean) => {
    if (!active) return;
    try {
      if (!(await stillValid())) revoke();
    } catch (error) {
      if (afterRevocation) revoke();
      else logger.debug('Re-checking the credential of an open stream failed', { userId, error });
    }
  };

  const unsubscribe = container.isRegistered(EventBusService)
    ? container.resolve(EventBusService).subscribe(credentialsRevokedChannel(userId), () => {
        void check(true);
      })
    : () => {};

  const timer = setInterval(() => {
    if (periodicInFlight) return;
    periodicInFlight = true;
    void check(false).finally(() => {
      periodicInFlight = false;
    });
  }, intervalMs);
  timer.unref?.();

  function stop() {
    if (!active) return;
    active = false;
    clearInterval(timer);
    unsubscribe();
  }

  return stop;
}

/** A browser session still authenticates while it exists and its account is not blocked or deleted. */
export function sessionStillValid(sessionId: string, userId: string): CredentialStillValid {
  return async () => {
    const session = await container.resolve(SessionService).getSession(sessionId);
    if (!session) return false;
    const user = await resolveLiveUser(container.resolve<DrizzleClient>(TOKENS.DrizzleClient), userId);
    return Boolean(user && !user.isBlocked);
  };
}

/** An API or OAuth token still authenticates the same account (revoked, expired and pre-reset tokens do not). */
export function bearerTokenStillValid(
  rawToken: string,
  userId: string,
  clientIp?: Promise<string | undefined>
): CredentialStillValid {
  return async () => {
    const result = await authenticateBearerToken(rawToken, { clientIp: await clientIp });
    return Boolean(result && result.user.id === userId && !result.user.isBlocked);
  };
}

/** The check for the credential that authenticated this request, or null when it is not a session or bearer token. */
function requestCredentialCheck(c: Context<AppEnv>, userId: string): CredentialStillValid | null {
  const authType = c.get('authType');
  if (authType === 'session') {
    const sessionId = c.get('sessionId');
    return sessionId ? sessionStillValid(sessionId, userId) : null;
  }
  if (authType === 'api-token' || authType === 'oauth-token') {
    const header = c.req.header('Authorization');
    if (!header?.startsWith('Bearer ')) return null;
    const clientIp = getClientIpForContext(c).catch(() => undefined);
    return bearerTokenStillValid(header.slice(7).trim(), userId, clientIp);
  }
  return null;
}

/**
 * `streamSSE` for authenticated routes: the stream ends when the credential that opened it stops authenticating its
 * user (a security reset of the account, sign-out, a block, an expired or revoked token).
 */
export const streamSSEWhileAuthenticated: typeof streamSSE = (c, cb, onError) => {
  const context = c as unknown as Context<AppEnv>;
  const userId = context.get('user')?.id;
  const stillValid = userId ? requestCredentialCheck(context, userId) : null;
  if (!userId || !stillValid) return streamSSE(c, cb, onError);

  return streamSSE(
    c,
    async (stream) => {
      const stop = watchCredential(userId, stillValid, () => stream.abort());
      stream.onAbort(stop);
      try {
        await cb(stream);
      } finally {
        stop();
      }
    },
    onError
  );
};
