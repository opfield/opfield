import { createChildLogger } from '@/lib/logger.js';
import type { ClientIpResolution } from '@/lib/request-ip.js';

const logger = createChildLogger('ClientAddress');

/** How often the warning repeats while clients keep arriving through the untrusted proxy. */
export const SHARED_CLIENT_ADDRESS_WARNING_INTERVAL_MS = 60 * 60 * 1000;

export const SHARED_CLIENT_ADDRESS_WARNING =
  'Clients reach Opfield through a proxy it does not trust: every client behind it has the address of the proxy, so one client can use up the sign-in and API request limits of all of them. Set the client address source to the proxy in the network settings and add the ranges the proxy connects from to Trusted proxy CIDRs.';

let lastWarnedAt: number | null = null;

/**
 * The check for a shared client address. Opfield cannot see a proxy in front of it before a request arrives, so the
 * first request after a start that came through an untrusted proxy (proxy headers present, not believed) logs the
 * warning, and it repeats at most every SHARED_CLIENT_ADDRESS_WARNING_INTERVAL_MS. Returns whether it warned.
 */
export function noteSharedClientAddress(resolution: ClientIpResolution, now = Date.now()): boolean {
  if (!resolution.sharedAddress) return false;
  if (lastWarnedAt !== null && now - lastWarnedAt < SHARED_CLIENT_ADDRESS_WARNING_INTERVAL_MS) return false;
  lastWarnedAt = now;
  logger.warn(SHARED_CLIENT_ADDRESS_WARNING, {
    proxyAddress: resolution.remoteAddress,
    reason: resolution.warning,
  });
  return true;
}

export function resetSharedClientAddressWarningForTests(): void {
  lastWarnedAt = null;
}
