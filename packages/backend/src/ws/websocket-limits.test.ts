import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  INFERENCE_RESPONSES_WEBSOCKET_PATH,
  limitWebSocketPayloadPerPath,
  WEBSOCKET_MAX_PAYLOAD_BYTES,
  WEBSOCKET_SOCKETS_PER_SUBJECT,
  WebSocketSubjectSlots,
  watchWebSocketPeers,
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

describe('watchWebSocketPeers', () => {
  const INTERVAL_MS = 40;
  let server: Server | null = null;
  let wss: WebSocketServer | null = null;
  const clients: WebSocket[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.terminate();
    for (const client of wss?.clients ?? []) client.terminate();
    await new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    wss = null;
  });

  async function startServer(): Promise<number> {
    wss = new WebSocketServer({ noServer: true });
    watchWebSocketPeers(wss, {
      intervalMs: INTERVAL_MS,
      exempt: (request) => request.url === INFERENCE_RESPONSES_WEBSOCKET_PATH,
    });
    server = createServer();
    server.on('upgrade', (request, socket, head) => {
      wss!.handleUpgrade(request, socket, head, (ws) => wss!.emit('connection', ws, request));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  async function connect(port: number, path: string, autoPong: boolean) {
    const client = new WebSocket(`ws://127.0.0.1:${port}${path}`, { autoPong });
    clients.push(client);
    const closed = new Promise<number>((resolve) => client.on('close', (code) => resolve(code)));
    let pings = 0;
    client.on('ping', () => {
      pings += 1;
    });
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.on('error', reject);
    });
    return { client, closed, pings: () => pings };
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('terminates a socket whose peer does not answer pings', async () => {
    const port = await startServer();
    const peer = await connect(port, '/api/events', false);
    // The connection is cut, not closed with a close frame.
    expect(await peer.closed).toBe(1006);
    expect(peer.pings()).toBe(2);
  });

  it('keeps a peer that answers pings, however long it sends nothing', async () => {
    const port = await startServer();
    const peer = await connect(port, '/api/nodes/node-1/exec', true);
    await wait(INTERVAL_MS * 10);
    expect(peer.client.readyState).toBe(WebSocket.OPEN);
    expect(peer.pings()).toBeGreaterThanOrEqual(4);
  });

  it('leaves exempt sockets to their own heartbeat', async () => {
    const port = await startServer();
    const peer = await connect(port, INFERENCE_RESPONSES_WEBSOCKET_PATH, false);
    await wait(INTERVAL_MS * 5);
    expect(peer.client.readyState).toBe(WebSocket.OPEN);
    expect(peer.pings()).toBe(0);
  });
});

describe('WebSocketSubjectSlots', () => {
  let server: Server | null = null;
  let wss: WebSocketServer | null = null;
  const clients: WebSocket[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.terminate();
    for (const client of wss?.clients ?? []) client.terminate();
    await new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    wss = null;
  });

  it('allows more sockets per subject than a browser opens', () => {
    expect(WEBSOCKET_SOCKETS_PER_SUBJECT).toBeGreaterThanOrEqual(255);
  });

  /** As in the app: the slot is taken before the upgrade, handed to the socket, and freed if no socket came of it. */
  async function startServer(slots: WebSocketSubjectSlots, refuseUpgradeOf?: string): Promise<number> {
    wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (socket, request) => slots.attach(socket, request));
    server = createServer();
    server.on('upgrade', (request, socket, head) => {
      const subject = String(request.headers['x-subject']);
      if (!slots.reserve(request, subject)) {
        socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (subject === refuseUpgradeOf) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } else {
        wss!.handleUpgrade(request, socket, head, (ws) => wss!.emit('connection', ws, request));
      }
      slots.releaseUnattached(request);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  function open(port: number, subject: string): Promise<{ client?: WebSocket; status?: number }> {
    return new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: { 'x-subject': subject } });
      clients.push(client);
      client.once('open', () => resolve({ client }));
      client.once('unexpected-response', (_request, response) => {
        resolve({ status: response.statusCode });
        client.terminate();
      });
      client.on('error', reject);
    });
  }

  function serverSocketsClosed(count: number): Promise<void> {
    return new Promise((resolve) => {
      let closed = 0;
      for (const socket of wss!.clients) {
        socket.once('close', () => {
          closed += 1;
          if (closed === count) resolve();
        });
      }
    });
  }

  it('refuses the socket past the limit of one subject and takes another subject', async () => {
    const slots = new WebSocketSubjectSlots(2);
    const port = await startServer(slots);
    expect((await open(port, 'user:a')).client).toBeDefined();
    expect((await open(port, 'user:a')).client).toBeDefined();
    expect(await open(port, 'user:a')).toEqual({ status: 429 });
    expect((await open(port, 'user:b')).client).toBeDefined();
    expect(slots.count('user:a')).toBe(2);
    expect(slots.count('user:b')).toBe(1);
  });

  it('frees the slot when the socket closes, is terminated or fails', async () => {
    const slots = new WebSocketSubjectSlots(1);
    const port = await startServer(slots);

    const first = await open(port, 'user:a');
    let closed = serverSocketsClosed(1);
    first.client!.close();
    await closed;
    expect(slots.count('user:a')).toBe(0);

    await open(port, 'user:a');
    closed = serverSocketsClosed(1);
    for (const socket of wss!.clients) socket.terminate();
    await closed;
    expect(slots.count('user:a')).toBe(0);

    const third = await open(port, 'user:a');
    expect(await open(port, 'user:a')).toEqual({ status: 429 });
    closed = serverSocketsClosed(1);
    // A peer that drops the connection without a close frame.
    third.client!.terminate();
    await closed;
    expect(slots.count('user:a')).toBe(0);
    expect((await open(port, 'user:a')).client).toBeDefined();
  });

  it('frees the slot of an upgrade that did not become a socket', async () => {
    const slots = new WebSocketSubjectSlots(1);
    const port = await startServer(slots, 'user:refused');
    expect(await open(port, 'user:refused')).toEqual({ status: 403 });
    expect(slots.count('user:refused')).toBe(0);
  });

  it('counts a request once and frees its slot once', () => {
    const slots = new WebSocketSubjectSlots(2);
    const request = {} as IncomingMessage;
    expect(slots.reserve(request, 'token:t')).toBe(true);
    expect(slots.reserve(request, 'token:t')).toBe(true);
    expect(slots.count('token:t')).toBe(1);
    slots.releaseUnattached(request);
    slots.releaseUnattached(request);
    expect(slots.count('token:t')).toBe(0);
  });
});
