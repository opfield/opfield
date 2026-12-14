import type { IncomingMessage } from 'node:http';
import type { WebSocket, WebSocketServer } from 'ws';

export const INFERENCE_RESPONSES_WEBSOCKET_PATH = '/api/inference/v1/responses';
export const EVENTS_WEBSOCKET_PATH = '/api/events';
export const ASSISTANT_WEBSOCKET_PATH = '/api/ai/ws';

/**
 * The largest frame a client may send on each kind of socket. ws reads a whole frame before a handler sees it, also
 * before the socket is authenticated, so each socket gets only what its messages need: event subscriptions are small,
 * assistant messages carry a prompt (attachments are uploaded over HTTP), a console carries typed or pasted input,
 * and a log stream reads small control messages only. The inference socket keeps its own setting.
 */
export const WEBSOCKET_MAX_PAYLOAD_BYTES = {
  events: 64 * 1024,
  assistant: 16 * 1024 * 1024,
  console: 4 * 1024 * 1024,
  other: 1024 * 1024,
} as const;

const CONSOLE_WEBSOCKET_PATHS = [
  /^\/api\/docker\/nodes\/[^/]+\/containers\/[^/]+\/exec$/,
  /^\/api\/nodes\/[^/]+\/exec$/,
] as const;

export function websocketMaxPayloadBytes(pathname: string, inferenceMaxPayloadBytes: number): number {
  if (pathname === INFERENCE_RESPONSES_WEBSOCKET_PATH) return inferenceMaxPayloadBytes;
  if (pathname === EVENTS_WEBSOCKET_PATH) return WEBSOCKET_MAX_PAYLOAD_BYTES.events;
  if (pathname === ASSISTANT_WEBSOCKET_PATH) return WEBSOCKET_MAX_PAYLOAD_BYTES.assistant;
  if (CONSOLE_WEBSOCKET_PATHS.some((pattern) => pattern.test(pathname))) return WEBSOCKET_MAX_PAYLOAD_BYTES.console;
  return WEBSOCKET_MAX_PAYLOAD_BYTES.other;
}

export function requestPathname(request: Pick<IncomingMessage, 'url'>): string {
  try {
    return new URL(request.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

/**
 * ws gives a socket the server's maxPayload at the moment it upgrades the request and keeps it for the socket's life.
 * The upgrade runs synchronously, so setting the option for the duration of each upgrade gives every socket the limit
 * of its own path.
 */
export function limitWebSocketPayloadPerPath(wss: WebSocketServer, limitFor: (pathname: string) => number): void {
  const handleUpgrade = wss.handleUpgrade.bind(wss);
  wss.handleUpgrade = ((request, socket, head, callback) => {
    const previous = wss.options.maxPayload;
    wss.options.maxPayload = limitFor(requestPathname(request));
    try {
      handleUpgrade(request, socket, head, callback);
    } finally {
      wss.options.maxPayload = previous;
    }
  }) as WebSocketServer['handleUpgrade'];
}

/** How often every socket is sent a protocol ping. */
export const WEBSOCKET_PING_INTERVAL_MS = 30_000;
/** A peer that answered none of this many pings in a row is gone. */
const WEBSOCKET_UNANSWERED_PING_LIMIT = 2;
const WEBSOCKET_OPEN = 1;

/**
 * Finds peers that are gone without closing (a dropped network, a suspended laptop): every interval each open socket
 * gets a protocol ping, and a socket whose peer answered none of the pings of the last two intervals is terminated.
 * Browsers and ws answer pings themselves, so a peer that is there stays for as long as it likes, also when it sends
 * nothing (a console or a log stream left open). A socket with frames still waiting to be written is left to TCP,
 * which ends the connection when its data is not acknowledged; a slow reader is not mistaken for a gone one.
 * `exempt` sockets keep a heartbeat of their own.
 */
export function watchWebSocketPeers(
  wss: WebSocketServer,
  options: { intervalMs?: number; exempt?: (request: IncomingMessage) => boolean } = {}
): () => void {
  const unanswered = new WeakMap<WebSocket, number>();
  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    if (options.exempt?.(request)) return;
    unanswered.set(socket, 0);
    socket.on('pong', () => unanswered.set(socket, 0));
  });
  const timer = setInterval(() => {
    for (const socket of wss.clients) {
      const count = unanswered.get(socket);
      if (count === undefined || socket.readyState !== WEBSOCKET_OPEN || socket.bufferedAmount > 0) continue;
      if (count >= WEBSOCKET_UNANSWERED_PING_LIMIT) {
        socket.terminate();
        continue;
      }
      unanswered.set(socket, count + 1);
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }
  }, options.intervalMs ?? WEBSOCKET_PING_INTERVAL_MS);
  timer.unref?.();
  const stop = () => clearInterval(timer);
  wss.once('close', stop);
  return stop;
}

/**
 * Open sockets one subject (the user of a browser session, or one token) may hold in this process. A browser opens at
 * most a few hundred sockets in all (Firefox 200, Chrome 255), and a console tab holds the events socket, the assistant
 * and a few consoles and log streams; a subject past this is not a person at a browser.
 */
export const WEBSOCKET_SOCKETS_PER_SUBJECT = 256;

interface WebSocketSlot {
  subject: string;
  attached: boolean;
  released: boolean;
}

/**
 * Counts open sockets per subject. A slot is taken for an upgrade request before it is upgraded (so concurrent
 * upgrades of one subject cannot pass the limit together), moves to the socket when the upgrade completes and is freed
 * when the socket closes, whatever closes it; an upgrade that does not complete frees it at once.
 */
export class WebSocketSubjectSlots {
  private readonly open = new Map<string, number>();
  private readonly pending = new WeakMap<IncomingMessage, WebSocketSlot>();

  constructor(readonly limit = WEBSOCKET_SOCKETS_PER_SUBJECT) {}

  /** Takes a slot for the upgrade request; false when its subject already holds `limit` sockets. */
  reserve(request: IncomingMessage, subject: string): boolean {
    if (this.pending.has(request)) return true;
    const count = this.open.get(subject) ?? 0;
    if (count >= this.limit) return false;
    this.open.set(subject, count + 1);
    this.pending.set(request, { subject, attached: false, released: false });
    return true;
  }

  /** Hands the request's slot to its socket: the slot is freed when the socket closes. */
  attach(socket: WebSocket, request: IncomingMessage): void {
    const slot = this.pending.get(request);
    if (!slot || slot.attached || slot.released) return;
    slot.attached = true;
    socket.once('close', () => this.release(slot));
  }

  /** Frees the slot of an upgrade request that did not become a socket. */
  releaseUnattached(request: IncomingMessage): void {
    const slot = this.pending.get(request);
    if (slot && !slot.attached) this.release(slot);
  }

  count(subject: string): number {
    return this.open.get(subject) ?? 0;
  }

  private release(slot: WebSocketSlot): void {
    if (slot.released) return;
    slot.released = true;
    const count = (this.open.get(slot.subject) ?? 1) - 1;
    if (count > 0) this.open.set(slot.subject, count);
    else this.open.delete(slot.subject);
  }
}

/**
 * The slots of this process. The limit holds per backend process: the backend runs as one process, and with more
 * than one each would allow the limit on its own.
 */
export const webSocketSubjectSlots = new WebSocketSubjectSlots();
