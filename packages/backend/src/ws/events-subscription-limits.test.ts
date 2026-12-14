import 'reflect-metadata';
import type { WSContext } from 'hono/ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { EventBusService } from '@/services/event-bus.service.js';
import {
  authenticateEventsConnection,
  CLOSE_GRACE_MS,
  createEventsWSHandlers,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_SUBSCRIPTIONS_PER_SOCKET,
} from './events.ws.js';

vi.mock('@/modules/auth/websocket-auth.js', () => ({
  resolveWebSocketCredentialContext: vi.fn(async () => ({
    user: { id: 'user-1' },
    scopes: ['docker:containers:view'],
  })),
}));

interface FakeSocket {
  ws: WSContext;
  sent: Array<Record<string, unknown>>;
  close: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
}

function fakeSocket(): FakeSocket {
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

let listeners: number;
const opened: Array<{ handlers: ReturnType<typeof createEventsWSHandlers>; socket: FakeSocket }> = [];

beforeEach(() => {
  listeners = 0;
  container.registerInstance(EventBusService, {
    subscribe: vi.fn(() => {
      listeners += 1;
      return () => {
        listeners -= 1;
      };
    }),
    getRetained: () => undefined,
  } as unknown as EventBusService);
});

afterEach(() => {
  for (const { handlers, socket } of opened.splice(0)) handlers.onClose(new Event('close'), socket.ws);
  container.reset();
  vi.useRealTimers();
});

async function openAuthenticated() {
  const handlers = createEventsWSHandlers();
  const socket = fakeSocket();
  handlers.onOpen(new Event('open'), socket.ws);
  await authenticateEventsConnection(socket.ws, 'session');
  opened.push({ handlers, socket });
  return { handlers, socket };
}

function message(data: unknown) {
  return { data: JSON.stringify(data) } as MessageEvent;
}

function subscribedReplies(socket: FakeSocket) {
  return socket.sent.filter((reply) => reply.type === 'subscribed') as Array<{
    channels: string[];
    rejected: string[];
  }>;
}

describe('event subscriptions per socket', () => {
  it('accepts the channels of a busy console tab and refuses subscriptions past the cap', async () => {
    const { handlers, socket } = await openAuthenticated();
    const baseline = listeners;
    const channels = Array.from({ length: MAX_SUBSCRIPTIONS_PER_SOCKET + 10 }, (_, index) => `docker.build.${index}`);
    // Sent in batches, the way the console subscribes as pages open.
    for (let start = 0; start < channels.length; start += 200) {
      await handlers.onMessage(message({ type: 'subscribe', channels: channels.slice(start, start + 200) }), socket.ws);
    }
    const replies = subscribedReplies(socket);
    const accepted = replies.flatMap((reply) => reply.channels);
    const rejected = replies.flatMap((reply) => reply.rejected);
    expect(accepted).toHaveLength(MAX_SUBSCRIPTIONS_PER_SOCKET);
    expect(rejected).toEqual(channels.slice(MAX_SUBSCRIPTIONS_PER_SOCKET));
    expect(listeners - baseline).toBe(MAX_SUBSCRIPTIONS_PER_SOCKET);

    // Subscribing again to a held channel still answers it, and an unsubscribe makes room.
    await handlers.onMessage(message({ type: 'subscribe', channels: ['docker.build.0'] }), socket.ws);
    expect(subscribedReplies(socket).at(-1)).toEqual({
      type: 'subscribed',
      channels: ['docker.build.0'],
      rejected: [],
    });
    await handlers.onMessage(message({ type: 'unsubscribe', channels: ['docker.build.1'] }), socket.ws);
    await handlers.onMessage(message({ type: 'subscribe', channels: ['docker.build.extra'] }), socket.ws);
    expect(subscribedReplies(socket).at(-1)).toMatchObject({ channels: ['docker.build.extra'], rejected: [] });
  });

  it('refuses a channel name longer than any real channel', async () => {
    const { handlers, socket } = await openAuthenticated();
    const longName = `docker.build.${'x'.repeat(MAX_CHANNEL_NAME_LENGTH)}`;
    await handlers.onMessage(message({ type: 'subscribe', channels: [longName, 'docker.build.ok'] }), socket.ws);
    expect(subscribedReplies(socket).at(-1)).toEqual({
      type: 'subscribed',
      channels: ['docker.build.ok'],
      rejected: [longName.slice(0, MAX_CHANNEL_NAME_LENGTH)],
    });
  });
});

describe('closing an events socket over its limits', () => {
  it('stops reading at once, processes nothing more and cuts the socket after the grace period', async () => {
    vi.useFakeTimers();
    const { handlers, socket } = await openAuthenticated();
    const tooLarge = { data: 'x'.repeat(64 * 1024 + 1) } as MessageEvent;
    await handlers.onMessage(tooLarge, socket.ws);

    expect(socket.close).toHaveBeenCalledWith(4008, 'message too large');
    expect(socket.pause).toHaveBeenCalledTimes(1);
    expect(socket.terminate).not.toHaveBeenCalled();

    const sentBefore = socket.sent.length;
    await handlers.onMessage(message({ type: 'subscribe', channels: ['docker.build.late'] }), socket.ws);
    await handlers.onMessage(message({ type: 'ping' }), socket.ws);
    expect(socket.sent).toHaveLength(sentBefore);

    vi.advanceTimersByTime(CLOSE_GRACE_MS);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('keeps a socket closed before its authentication finished from being authenticated', async () => {
    const handlers = createEventsWSHandlers();
    const socket = fakeSocket();
    handlers.onOpen(new Event('open'), socket.ws);
    opened.push({ handlers, socket });
    await handlers.onMessage({ data: 'x'.repeat(64 * 1024 + 1) } as MessageEvent, socket.ws);
    await authenticateEventsConnection(socket.ws, 'session');
    expect(socket.sent.some((reply) => reply.type === 'permissions')).toBe(false);
  });
});
