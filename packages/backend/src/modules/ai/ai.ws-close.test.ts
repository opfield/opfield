import 'reflect-metadata';
import type { WSContext } from 'hono/ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WEBSOCKET_CLOSE_GRACE_MS } from '@/ws/close-and-cut.js';
import { AI_WS_MAX_PRE_AUTH_MESSAGES, authenticateWSConnection, createWSHandlers } from './ai.ws.js';

vi.mock('@/modules/auth/live-session-user.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/auth/live-session-user.js')>()),
  resolveLiveSessionUser: vi.fn(async () => null),
}));

function fakeSocket() {
  const sent: Array<Record<string, unknown>> = [];
  const close = vi.fn();
  const pause = vi.fn();
  const terminate = vi.fn();
  const ws = {
    send: (data: string) => sent.push(JSON.parse(data)),
    close,
    raw: { pause, terminate },
  } as unknown as WSContext;
  return { ws, sent, close, pause, terminate };
}

const message = (data: unknown) => ({ data: JSON.stringify(data) }) as MessageEvent;

afterEach(() => vi.useRealTimers());

describe('assistant socket closing', () => {
  it('closes a socket whose session does not authenticate and stops reading it', async () => {
    vi.useFakeTimers();
    const handlers = createWSHandlers();
    const socket = fakeSocket();
    handlers.onOpen(new Event('open'), socket.ws);

    expect(await authenticateWSConnection(socket.ws, 'expired-session')).toBe(false);

    expect(socket.sent).toEqual([{ type: 'auth_error', message: 'Invalid or expired session' }]);
    expect(socket.close).toHaveBeenCalledWith(4001, 'Invalid or expired session');
    expect(socket.pause).toHaveBeenCalledTimes(1);

    await handlers.onMessage(message({ type: 'ping' }), socket.ws);
    await handlers.onMessage(message({ type: 'chat', content: 'hello' }), socket.ws);
    expect(socket.sent).toHaveLength(1);

    vi.advanceTimersByTime(WEBSOCKET_CLOSE_GRACE_MS);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
    handlers.onClose(new Event('close'), socket.ws);
  });

  it('closes a socket that keeps sending before it is authenticated', async () => {
    const handlers = createWSHandlers();
    const socket = fakeSocket();
    handlers.onOpen(new Event('open'), socket.ws);

    // Pings stay free; the client sends nothing else before auth_ok.
    for (let index = 0; index < 100; index++) await handlers.onMessage(message({ type: 'ping' }), socket.ws);
    expect(socket.close).not.toHaveBeenCalled();

    for (let index = 0; index < AI_WS_MAX_PRE_AUTH_MESSAGES; index++) {
      await handlers.onMessage(message({ type: 'chat', content: 'early' }), socket.ws);
    }
    expect(socket.close).not.toHaveBeenCalled();
    await handlers.onMessage(message({ type: 'chat', content: 'one too many' }), socket.ws);
    expect(socket.close).toHaveBeenCalledWith(4008, 'Too many messages before authentication');
    expect(socket.pause).toHaveBeenCalledTimes(1);
    handlers.onClose(new Event('close'), socket.ws);
  });

  it('does not let an authentication that finishes after the close reopen the socket', async () => {
    const handlers = createWSHandlers();
    const socket = fakeSocket();
    handlers.onOpen(new Event('open'), socket.ws);
    for (let index = 0; index <= AI_WS_MAX_PRE_AUTH_MESSAGES; index++) {
      await handlers.onMessage(message({ type: 'chat', content: 'early' }), socket.ws);
    }
    const sentBefore = socket.sent.length;
    expect(await authenticateWSConnection(socket.ws, 'session')).toBe(false);
    expect(socket.sent).toHaveLength(sentBefore);
    expect(socket.close).toHaveBeenCalledTimes(1);
    handlers.onClose(new Event('close'), socket.ws);
  });
});
