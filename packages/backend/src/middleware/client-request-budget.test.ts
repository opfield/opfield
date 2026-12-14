import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { container } from '@/container.js';
import { AppError } from '@/middleware/error-handler.js';
import { getEnvironmentSettingsSnapshot } from '@/modules/settings/environment-settings.service.js';
import type { AppEnv } from '@/types.js';
import { CLIENT_REQUEST_BUDGET_FACTOR, createClientRequestBudget } from './client-request-budget.js';

function budgetApp(options: Parameters<typeof createClientRequestBudget>[0]) {
  const app = new Hono<AppEnv>();
  app.onError((error, c) =>
    error instanceof AppError
      ? c.json({ code: error.code }, error.statusCode as 429)
      : c.json({ code: 'INTERNAL' }, 500)
  );
  app.use('*', createClientRequestBudget(options));
  app.get('/', (c) => c.text('ok'));
  return app;
}

const fromHeader = async (c: { req: { header(name: string): string | undefined } }) => c.req.header('x-client');

afterEach(() => container.reset());

describe('client request budget', () => {
  it('refuses an address past its budget with 429 and Retry-After, before the route runs', async () => {
    let now = 0;
    const app = budgetApp({
      limits: () => ({ maxRequests: 3, windowMs: 60_000 }),
      now: () => now,
      clientAddress: fromHeader,
    });
    for (let index = 0; index < 3; index++) {
      expect((await app.request('/', { headers: { 'x-client': '192.0.2.1' } })).status).toBe(200);
    }
    now = 15_000;
    const refused = await app.request('/', { headers: { 'x-client': '192.0.2.1' } });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ code: 'RATE_LIMIT_EXCEEDED' });
    expect(refused.headers.get('Retry-After')).toBe('45');
  });

  it('counts each address on its own and an IPv6 /64 as one address', async () => {
    const app = budgetApp({
      limits: () => ({ maxRequests: 2, windowMs: 60_000 }),
      now: () => 0,
      clientAddress: fromHeader,
    });
    await app.request('/', { headers: { 'x-client': '2001:db8:1:2::1' } });
    await app.request('/', { headers: { 'x-client': '2001:db8:1:2::2' } });
    expect((await app.request('/', { headers: { 'x-client': '2001:db8:1:2::3' } })).status).toBe(429);
    expect((await app.request('/', { headers: { 'x-client': '2001:db8:1:3::1' } })).status).toBe(200);
    expect((await app.request('/', { headers: { 'x-client': '192.0.2.2' } })).status).toBe(200);
  });

  it('gives the address a new budget when its window has passed', async () => {
    let now = 0;
    const app = budgetApp({
      limits: () => ({ maxRequests: 1, windowMs: 1_000 }),
      now: () => now,
      clientAddress: fromHeader,
    });
    expect((await app.request('/', { headers: { 'x-client': '192.0.2.3' } })).status).toBe(200);
    expect((await app.request('/', { headers: { 'x-client': '192.0.2.3' } })).status).toBe(429);
    now = 1_000;
    expect((await app.request('/', { headers: { 'x-client': '192.0.2.3' } })).status).toBe(200);
  });

  it('keeps a bounded number of addresses, dropping the oldest windows first', async () => {
    const app = budgetApp({
      limits: () => ({ maxRequests: 1, windowMs: 60_000 }),
      maxAddresses: 10,
      now: () => 0,
      clientAddress: fromHeader,
    });
    expect((await app.request('/', { headers: { 'x-client': '198.51.100.0' } })).status).toBe(200);
    expect((await app.request('/', { headers: { 'x-client': '198.51.100.0' } })).status).toBe(429);
    for (let index = 1; index <= 10; index++) {
      await app.request('/', { headers: { 'x-client': `198.51.100.${index}` } });
    }
    // The first address was the oldest window and was dropped to make room.
    expect((await app.request('/', { headers: { 'x-client': '198.51.100.0' } })).status).toBe(200);
    // A recent one still has its count.
    expect((await app.request('/', { headers: { 'x-client': '198.51.100.10' } })).status).toBe(429);
  });

  it('by default allows several times the largest per-client budget, so normal console use never meets it', () => {
    const limits = getEnvironmentSettingsSnapshot().rateLimits;
    const largest = Math.max(limits.maxRequests, limits.sessionMaxRequests, limits.inferenceMaxRequests);
    expect(CLIENT_REQUEST_BUDGET_FACTOR).toBeGreaterThanOrEqual(4);
    // 1200 per address, 6000 per session and 1800 inference requests a minute by default.
    expect(largest * CLIENT_REQUEST_BUDGET_FACTOR).toBeGreaterThanOrEqual(24_000);
  });

  it('counts requests whose address is unknown in one budget without failing them', async () => {
    const app = budgetApp({ limits: () => ({ maxRequests: 2, windowMs: 60_000 }), now: () => 0 });
    expect((await app.request('/')).status).toBe(200);
    expect((await app.request('/')).status).toBe(200);
    expect((await app.request('/')).status).toBe(429);
  });
});
