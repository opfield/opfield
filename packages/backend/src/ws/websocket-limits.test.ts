import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  INFERENCE_RESPONSES_WEBSOCKET_PATH,
  limitWebSocketPayloadPerPath,
  WEBSOCKET_MAX_PAYLOAD_BYTES,
  websocketMaxPayloadBytes,
} from './websocket-limits.js';

const INFERENCE_LIMIT = 128 * 1024 * 1024;

describe('websocketMaxPayloadBytes', () => {
  it.each([
    ['/api/events', WEBSOCKET_MAX_PAYLOAD_BYTES.events],
    ['/api/ai/ws', WEBSOCKET_MAX_PAYLOAD_BYTES.assistant],
    ['/api/docker/nodes/node-1/containers/abc/exec', WEBSOCKET_MAX_PAYLOAD_BYTES.console],
    ['/api/nodes/node-1/exec', WEBSOCKET_MAX_PAYLOAD_BYTES.console],
    ['/api/docker/nodes/node-1/containers/abc/logs/stream', WEBSOCKET_MAX_PAYLOAD_BYTES.other],
    ['/api/unknown', WEBSOCKET_MAX_PAYLOAD_BYTES.other],
    [INFERENCE_RESPONSES_WEBSOCKET_PATH, INFERENCE_LIMIT],
  ])('gives %s its own frame limit', (pathname, expected) => {
    expect(websocketMaxPayloadBytes(pathname, INFERENCE_LIMIT)).toBe(expected);
  });

  it('leaves room for normal work on each socket', () => {
    // A subscribe message names a few hundred channels; a pasted console block and an assistant prompt are larger.
    expect(WEBSOCKET_MAX_PAYLOAD_BYTES.events).toBeGreaterThanOrEqual(64 * 1024);
    expect(WEBSOCKET_MAX_PAYLOAD_BYTES.console).toBeGreaterThanOrEqual(1024 * 1024);
    expect(WEBSOCKET_MAX_PAYLOAD_BYTES.assistant).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  });
});

describe('limitWebSocketPayloadPerPath', () => {
  let server: Server | null = null;
  let wss: WebSocketServer | null = null;

  afterEach(async () => {
    for (const client of wss?.clients ?? []) client.terminate();
    await new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    wss = null;
  });

  async function startEchoServer(): Promise<number> {
    wss = new WebSocketServer({ noServer: true, maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES.other });
    limitWebSocketPayloadPerPath(wss, (pathname) => websocketMaxPayloadBytes(pathname, INFERENCE_LIMIT));
    wss.on('connection', (socket) => {
      // As in @hono/node-ws: a frame over the limit is reported on the socket and closes it with 1009.
      socket.on('error', () => {});
      socket.on('message', (data) => socket.send(String((data as Buffer).length)));
    });
    server = createServer();
    server.on('upgrade', (request, socket, head) => {
      wss!.handleUpgrade(request, socket, head, (ws) => wss!.emit('connection', ws, request));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  function sendFrame(port: number, path: string, bytes: number): Promise<{ reply?: string; closeCode?: number }> {
    return new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      client.on('open', () => client.send(Buffer.alloc(bytes, 0x61)));
      client.on('message', (data) => {
        resolve({ reply: String(data) });
        client.close();
      });
      client.on('close', (code) => resolve({ closeCode: code }));
      client.on('error', reject);
    });
  }

  it('closes an events socket that sends a frame past its limit', async () => {
    const port = await startEchoServer();
    expect(await sendFrame(port, '/api/events', WEBSOCKET_MAX_PAYLOAD_BYTES.events + 1)).toEqual({ closeCode: 1009 });
    expect(await sendFrame(port, '/api/events', 4096)).toEqual({ reply: '4096' });
  });

  it('accepts on the assistant socket a frame the events socket refuses', async () => {
    const port = await startEchoServer();
    const size = WEBSOCKET_MAX_PAYLOAD_BYTES.events + 1;
    expect(await sendFrame(port, '/api/ai/ws', size)).toEqual({ reply: String(size) });
  });

  it('keeps the server default for other sockets after a socket with a larger limit upgraded', async () => {
    const port = await startEchoServer();
    await sendFrame(port, '/api/ai/ws', 16);
    expect(wss!.options.maxPayload).toBe(WEBSOCKET_MAX_PAYLOAD_BYTES.other);
    expect(await sendFrame(port, '/api/unknown', WEBSOCKET_MAX_PAYLOAD_BYTES.other + 1)).toEqual({ closeCode: 1009 });
  });
});
