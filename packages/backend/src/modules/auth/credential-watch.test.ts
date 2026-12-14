import 'reflect-metadata';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { EventBusService } from '@/services/event-bus.service.js';
import { SessionService } from '@/services/session.service.js';
import type { AppEnv, User } from '@/types.js';
import { credentialsRevokedChannel } from './credential-epoch.js';
import { streamSSEWhileAuthenticated, watchCredential } from './credential-watch.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('watchCredential', () => {
  let eventBus: EventBusService;

  beforeEach(() => {
    eventBus = new EventBusService();
    container.registerInstance(EventBusService, eventBus);
  });

  afterEach(() => {
    container.reset();
    vi.useRealTimers();
  });

  it('closes the stream when a security reset of its account leaves the credential invalid', async () => {
    const onRevoked = vi.fn();
    watchCredential('user-1', async () => false, onRevoked);

    eventBus.publish(credentialsRevokedChannel('user-1'), { userId: 'user-1', at: Date.now() });
    await flush();

    expect(onRevoked).toHaveBeenCalledTimes(1);
  });

  it('keeps streams of other accounts and streams whose credential is still valid', async () => {
    const otherAccount = vi.fn();
    const stillValid = vi.fn();
    watchCredential('user-2', async () => false, otherAccount);
    watchCredential('user-1', async () => true, stillValid);

    eventBus.publish(credentialsRevokedChannel('user-1'), { userId: 'user-1', at: Date.now() });
    await flush();

    expect(otherAccount).not.toHaveBeenCalled();
    expect(stillValid).not.toHaveBeenCalled();
  });

  it('closes the stream when the check fails after a revocation', async () => {
    const onRevoked = vi.fn();
    watchCredential('user-1', async () => Promise.reject(new Error('redis down')), onRevoked);

    eventBus.publish(credentialsRevokedChannel('user-1'), { userId: 'user-1', at: Date.now() });
    await flush();

    expect(onRevoked).toHaveBeenCalledTimes(1);
  });

  it('re-checks periodically and keeps the stream when a periodic check fails', async () => {
    vi.useFakeTimers();
    let valid: boolean | Error = new Error('timeout');
    const onRevoked = vi.fn();
    watchCredential(
      'user-1',
      async () => {
        if (valid instanceof Error) throw valid;
        return valid;
      },
      onRevoked,
      1_000
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(onRevoked).not.toHaveBeenCalled();

    valid = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onRevoked).toHaveBeenCalledTimes(1);
  });

  it('stops watching once stopped', async () => {
    const onRevoked = vi.fn();
    const stop = watchCredential('user-1', async () => false, onRevoked);
    stop();

    eventBus.publish(credentialsRevokedChannel('user-1'), { userId: 'user-1', at: Date.now() });
    await flush();

    expect(onRevoked).not.toHaveBeenCalled();
  });
});

describe('streamSSEWhileAuthenticated', () => {
  const USER = { id: 'user-1', email: 'user@example.com', scopes: [], isBlocked: false } as unknown as User;

  afterEach(() => {
    container.reset();
  });

  it('ends an open event stream when the session that opened it is gone after a security reset', async () => {
    const eventBus = new EventBusService();
    container.registerInstance(EventBusService, eventBus);
    container.registerInstance(SessionService, {
      getSession: vi.fn().mockResolvedValue(null),
    } as unknown as SessionService);
    const aborted = vi.fn();
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('user', USER);
      c.set('authType', 'session');
      c.set('sessionId', 'session-1');
      await next();
    });
    app.get('/stream', (c) =>
      streamSSEWhileAuthenticated(c, async (stream) => {
        stream.onAbort(aborted);
        await stream.writeSSE({ event: 'connected', data: '{}' });
        await new Promise(() => {});
      })
    );

    const response = await app.request('/stream');
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('event: connected');

    eventBus.publish(credentialsRevokedChannel(USER.id), { userId: USER.id, at: Date.now() });

    const next = await reader.read();
    expect(next.done).toBe(true);
    expect(aborted).toHaveBeenCalled();
  });
});
