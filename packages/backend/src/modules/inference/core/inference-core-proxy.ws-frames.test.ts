import 'reflect-metadata';
import type { WSContext } from 'hono/ws';
import { describe, expect, it, vi } from 'vitest';
import { createCoreResponsesWSHandlers, type InferenceCoreWebSocketAuth } from './inference-core-proxy.ws.js';

vi.mock('../inference-limit.middleware.js', () => ({
  consumeInferenceRateLimit: vi.fn(async () => ({ limit: 100, remaining: 99 })),
  acquireInferenceConcurrency: vi.fn(),
}));

const auth = {
  user: { id: 'user-1' },
  tokenId: 'token-1',
  tokenPrefix: 'opfi_123',
  rawToken: 'opfi_secret',
} as unknown as InferenceCoreWebSocketAuth;

function socket() {
  const sent: Record<string, unknown>[] = [];
  const ws = {
    send: (data: string) => sent.push(JSON.parse(data)),
    close: vi.fn(),
    readyState: 1,
  } as unknown as WSContext;
  return { ws, sent };
}

describe('inference WebSocket frames', () => {
  it.each([
    'null',
    '[]',
    '42',
    '"response.create"',
    'true',
  ])('answers the JSON frame %s with an error', async (data) => {
    const handlers = createCoreResponsesWSHandlers(auth, 1024 * 1024);
    const { ws, sent } = socket();
    await expect(handlers.onMessage?.({ data } as MessageEvent, ws)).resolves.toBeUndefined();
    expect(sent).toEqual([
      expect.objectContaining({
        type: 'error',
        status: 400,
        error: expect.objectContaining({ code: 'invalid_request_error' }),
      }),
    ]);
  });

  it('answers a frame whose handling fails with an error instead of rejecting', async () => {
    const handlers = createCoreResponsesWSHandlers(auth, () => {
      throw new Error('settings are unavailable');
    });
    const { ws, sent } = socket();
    await expect(
      handlers.onMessage?.({ data: '{"type":"response.create"}' } as MessageEvent, ws)
    ).resolves.toBeUndefined();
    expect(sent).toEqual([expect.objectContaining({ type: 'error', status: 500 })]);
  });
});
