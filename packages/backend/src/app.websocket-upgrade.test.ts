import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createNodeWebSocket } from '@hono/node-ws';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { container } from '@/container.js';
import { getPublicAuthMethods } from '@/modules/auth/public-auth-methods.js';
import { SessionService } from '@/services/session.service.js';
import type { AppEnv } from '@/types.js';
import { WEBSOCKET_SOCKETS_PER_SUBJECT, webSocketSubjectSlots } from '@/ws/websocket-limits.js';
import {
  LOGIN_PAGE_AUTH_METHODS_CACHE_MS,
  loginPageAuthMethods,
  refuseAnonymousUpgrade,
  resetLoginPageAuthMethodsCacheForTests,
} from './app.js';
import { guardWebSocketUpgrades } from './lib/websocket-upgrade-guard.js';

vi.mock('@/modules/auth/public-auth-methods.js', () => ({ getPublicAuthMethods: vi.fn() }));

const ORIGIN = 'http://opfield.test';

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('APP_URL', ORIGIN);
  vi.stubEnv('DATABASE_URL', 'http://localhost/db');
  vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  vi.stubEnv('PKI_MASTER_KEY', '0'.repeat(64));
  vi.mocked(getPublicAuthMethods).mockReset();
  resetLoginPageAuthMethodsCacheForTests();
});

afterEach(() => {
  container.reset();
  vi.unstubAllEnvs();
});

function upgradeApp(kind: 'session' | 'programmatic') {
  const app = new Hono<AppEnv>();
  app.get('/socket', refuseAnonymousUpgrade(kind), (c) => c.text('upgraded'));
  return app;
}

function upgrade(headers: Record<string, string> = {}) {
  return { headers: { host: 'opfield.test', origin: ORIGIN, upgrade: 'websocket', connection: 'Upgrade', ...headers } };
}

function registerSessions(getSession: (id: string) => Promise<unknown>) {
  container.registerInstance(SessionService, { getSession: vi.fn(getSession) } as unknown as SessionService);
}

describe('WebSocket upgrade without a credential', () => {
  it('is refused with 401 before a socket is opened', async () => {
    const response = await upgradeApp('session').request('/socket', upgrade());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  });

  it('is refused when its session cookie names no live session', async () => {
    registerSessions(async () => null);
    const response = await upgradeApp('session').request('/socket', upgrade({ cookie: 'session_id=expired' }));
    expect(response.status).toBe(401);
  });

  it('is refused when the cookie comes from a foreign origin', async () => {
    registerSessions(async () => ({ id: 'live' }));
    const response = await upgradeApp('session').request(
      '/socket',
      upgrade({ cookie: 'session_id=live', origin: 'https://evil.example' })
    );
    expect(response.status).toBe(401);
  });

  it('goes through with a live session', async () => {
    registerSessions(async (id) => (id === 'live' ? { id } : null));
    const response = await upgradeApp('session').request('/socket', upgrade({ cookie: 'session_id=live' }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('upgraded');
  });

  it('leaves a bearer token on a programmatic socket to the socket authentication', async () => {
    const response = await upgradeApp('programmatic').request(
      '/socket',
      upgrade({ authorization: 'Bearer gw_token', origin: '' })
    );
    expect(response.status).toBe(200);
  });

  it('does not take a bearer token on a session socket', async () => {
    const response = await upgradeApp('session').request('/socket', upgrade({ authorization: 'Bearer gw_token' }));
    expect(response.status).toBe(401);
  });

  it('lets the upgrade through when sessions cannot be checked, leaving it to the socket', async () => {
    registerSessions(async () => {
      throw new Error('redis down');
    });
    const response = await upgradeApp('session').request('/socket', upgrade({ cookie: 'session_id=live' }));
    expect(response.status).toBe(200);
  });

  it('does not touch a plain HTTP request to the same path', async () => {
    const response = await upgradeApp('session').request('/socket');
    expect(response.status).toBe(200);
  });
});

describe('WebSocket sockets per subject', () => {
  async function startServer() {
    const app = new Hono<AppEnv>();
    const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app });
    wss.on('connection', (socket, request) => webSocketSubjectSlots.attach(socket, request));
    app.get(
      '/socket',
      refuseAnonymousUpgrade('programmatic'),
      upgradeWebSocket(() => ({}))
    );
    app.get('/plain', refuseAnonymousUpgrade('programmatic'), (c) => c.text('no socket'));
    const server = createServer();
    guardWebSocketUpgrades(injectWebSocket)(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const clients: WebSocket[] = [];
    const open = (token: string, path = '/socket') =>
      new Promise<{ client?: WebSocket; status?: number }>((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
          headers: { host: 'opfield.test', authorization: `Bearer ${token}` },
        });
        clients.push(client);
        client.once('open', () => resolve({ client }));
        client.once('unexpected-response', (_request, response) => {
          resolve({ status: response.statusCode });
          client.terminate();
        });
        client.on('error', reject);
      });
    const stop = async () => {
      for (const client of clients) client.terminate();
      for (const socket of wss.clients) socket.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    };
    return { open, wss, stop };
  }

  it('refuses the socket past the limit of one token with 429 before the upgrade and frees slots on close', async () => {
    const { open, wss, stop } = await startServer();
    try {
      const opened = await Promise.all(
        Array.from({ length: WEBSOCKET_SOCKETS_PER_SUBJECT }, () => open('gw_first_token'))
      );
      expect(opened.every((result) => result.client)).toBe(true);
      expect(await open('gw_first_token')).toEqual({ status: 429 });
      expect((await open('gw_second_token')).client).toBeDefined();

      const closed = new Promise((resolve) => {
        for (const socket of wss.clients) socket.once('close', resolve);
      });
      opened[0].client!.close();
      await closed;
      expect((await open('gw_first_token')).client).toBeDefined();
    } finally {
      await stop();
    }
  });

  it('frees the slot of an upgrade the route answered without a socket', async () => {
    const { open, stop } = await startServer();
    try {
      expect(await open('gw_plain_token', '/plain')).toEqual({ status: 200 });
      const subject = `token:${createHash('sha256').update('gw_plain_token').digest('base64url')}`;
      expect(webSocketSubjectSlots.count(subject)).toBe(0);
    } finally {
      await stop();
    }
  });
});

describe('sign-in page auth methods', () => {
  const methods = { password: true } as unknown as Awaited<ReturnType<typeof getPublicAuthMethods>>;

  it('reads the auth settings at most once in a few seconds for every page view', async () => {
    vi.mocked(getPublicAuthMethods).mockResolvedValue(methods);
    for (let index = 0; index < 50; index++) expect(await loginPageAuthMethods(1_000 + index)).toBe(methods);
    expect(getPublicAuthMethods).toHaveBeenCalledTimes(1);

    await loginPageAuthMethods(1_000 + LOGIN_PAGE_AUTH_METHODS_CACHE_MS);
    expect(getPublicAuthMethods).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    vi.mocked(getPublicAuthMethods).mockRejectedValueOnce(new Error('database down')).mockResolvedValue(methods);
    await expect(loginPageAuthMethods(0)).rejects.toThrow('database down');
    expect(await loginPageAuthMethods(1)).toBe(methods);
    expect(getPublicAuthMethods).toHaveBeenCalledTimes(2);
  });
});
