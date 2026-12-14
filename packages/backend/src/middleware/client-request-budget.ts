import type { Context, MiddlewareHandler } from 'hono';
import { getClientIpForContext } from '@/lib/request-ip.js';
import { AppError } from '@/middleware/error-handler.js';
import { rateLimitAddress } from '@/middleware/rate-limit.js';
import { getEnvironmentSettingsSnapshot } from '@/modules/settings/environment-settings.service.js';
import type { AppEnv } from '@/types.js';

/**
 * How many times the largest configured per-client budget one address may send in a window before any other work
 * (host and setup guards, static files, pages). Well above what the console and the API do from one address (several
 * signed-in browsers behind one NAT included); only a runaway client reaches it.
 */
export const CLIENT_REQUEST_BUDGET_FACTOR = 4;
/** Addresses counted at once; the oldest window is dropped first when very many addresses fill it. */
export const CLIENT_REQUEST_BUDGET_MAX_ADDRESSES = 50_000;

interface Window {
  startedAt: number;
  count: number;
}

export interface ClientRequestBudgetLimits {
  /** The requests one address may send per window. */
  maxRequests: number;
  windowMs: number;
}

export interface ClientRequestBudgetOptions {
  limits?: () => ClientRequestBudgetLimits;
  maxAddresses?: number;
  now?: () => number;
  clientAddress?: (c: Context<AppEnv>) => Promise<string | undefined>;
}

function defaultLimits(): ClientRequestBudgetLimits {
  const limits = getEnvironmentSettingsSnapshot().rateLimits;
  return {
    maxRequests:
      Math.max(limits.maxRequests, limits.sessionMaxRequests, limits.inferenceMaxRequests) *
      CLIENT_REQUEST_BUDGET_FACTOR,
    windowMs: limits.windowMs,
  };
}

/**
 * A request budget per client address kept in process memory: no Redis or database round trip, so it can run ahead
 * of everything else and refuse excess requests before they cost anything. The per-route limiters stay as they are.
 */
export function createClientRequestBudget(options: ClientRequestBudgetOptions = {}): MiddlewareHandler<AppEnv> {
  const windows = new Map<string, Window>();
  const maxAddresses = options.maxAddresses ?? CLIENT_REQUEST_BUDGET_MAX_ADDRESSES;
  const now = options.now ?? Date.now;
  const limitsOf = options.limits ?? defaultLimits;
  const clientAddress = options.clientAddress ?? getClientIpForContext;

  return async (c, next) => {
    const key = rateLimitAddress((await clientAddress(c)) ?? '');
    const at = now();
    const { maxRequests, windowMs: length } = limitsOf();
    let window = windows.get(key);
    if (!window || at - window.startedAt >= length) {
      if (window) windows.delete(key);
      window = { startedAt: at, count: 0 };
      if (windows.size >= maxAddresses) dropOldest(windows, maxAddresses);
      // Insertion order is the order windows started: the first entries are the oldest.
      windows.set(key, window);
    }
    window.count += 1;
    if (window.count > maxRequests) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((window.startedAt + length - at) / 1000))));
      throw new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests, please try again later');
    }
    await next();
  };
}

/** Drops the oldest windows (the first entries) until a tenth of the room is free. */
function dropOldest(windows: Map<string, Window>, maxAddresses: number): void {
  const target = Math.floor(maxAddresses * 0.9);
  for (const key of windows.keys()) {
    if (windows.size <= target) return;
    windows.delete(key);
  }
}
