import type { IncomingMessage } from 'node:http';
import type { WebSocketServer } from 'ws';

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
