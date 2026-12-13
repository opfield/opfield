import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { createNodeWebSocket } from '@hono/node-ws';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { guardUpgradeListener, guardWebSocketUpgrades, upgradeRequestAcceptable } from './websocket-upgrade-guard.js';

function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  return socket as unknown as Duplex & { end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
}

const request = (url: string, headers: Record<string, string> = {}) => ({ url, headers }) as unknown as IncomingMessage;

function rawUpgrade(port: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = connect(port, '127.0.0.1', () => {
      client.write(
        `GET ${target} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
      );
    });
    let answer = '';
    client.on('data', (chunk) => {
      answer += chunk.toString();
      if (answer.includes('\r\n\r\n')) {
        client.destroy();
        resolve(answer);
      }
    });
    client.on('end', () => resolve(answer));
    client.on('close', () => resolve(answer));
    client.on('error', reject);
  });
}

describe('WebSocket upgrade guard', () => {
  it('accepts origin-form targets and refuses what the adapter cannot parse', () => {
    expect(upgradeRequestAcceptable(request('/api/ai/ws?x=1'))).toBe(true);
    expect(upgradeRequestAcceptable(request('//'))).toBe(false);
    expect(upgradeRequestAcceptable(request('//evil.example/x'))).toBe(false);
    expect(upgradeRequestAcceptable(request('http://localhost/api'))).toBe(false);
    expect(upgradeRequestAcceptable(request('*'))).toBe(false);
    expect(upgradeRequestAcceptable(request('/x', { 'x-bad': 'a\u0000b' }))).toBe(false);
  });

  it('closes the socket when the listener fails, without an unhandled rejection', async () => {
    const socket = fakeSocket();
    const failing = vi.fn(async () => {
      throw new TypeError('Invalid URL');
    });
    guardUpgradeListener(failing)(request('/api/x'), socket, Buffer.alloc(0));
    await new Promise((resolve) => setImmediate(resolve));
    expect(socket.destroy).toHaveBeenCalled();
    // A reset socket is not an uncaught error event.
    expect(() => socket.emit('error', new Error('ECONNRESET'))).not.toThrow();

    const refused = fakeSocket();
    guardUpgradeListener(failing)(request('//'), refused, Buffer.alloc(0));
    expect(refused.end).toHaveBeenCalledWith(expect.stringContaining('400 Bad Request'));
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('answers a malformed upgrade target with 400 and keeps upgrading valid ones', async () => {
    const app = new Hono();
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    app.get(
      '/ws',
      upgradeWebSocket(() => ({}))
    );
    const server = createServer();
    guardWebSocketUpgrades(injectWebSocket)(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      expect(await rawUpgrade(port, '//')).toContain('400 Bad Request');
      expect(await rawUpgrade(port, '/ws')).toContain('101 Switching Protocols');
      expect(server.listening).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
