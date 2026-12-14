import type { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { NodeWebSocket } from '@hono/node-ws';
import { logger } from '@/lib/logger.js';
import { webSocketSubjectSlots } from '@/ws/websocket-limits.js';

type InjectWebSocket = NodeWebSocket['injectWebSocket'];
type UpgradeServer = Parameters<InjectWebSocket>[0];
type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => unknown;

const BAD_REQUEST = 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

/**
 * Whether the WebSocket adapter can take this upgrade request: an origin-form target that parses as a URL and
 * header values a fetch Headers object accepts. The adapter builds both before it answers, outside any error handler.
 */
export function upgradeRequestAcceptable(request: Pick<IncomingMessage, 'url' | 'headers'>): boolean {
  const target = request.url ?? '/';
  if (!target.startsWith('/') || target.startsWith('//') || !URL.canParse(target, 'http://localhost')) return false;
  try {
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) {
      if (value) headers.append(key, Array.isArray(value) ? (value[0] ?? '') : value);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The adapter's upgrade listener, guarded: a socket error during the upgrade is ignored instead of thrown, a request
 * the adapter cannot parse gets 400, a failure of the (async) listener closes that socket instead of becoming an
 * unhandled rejection, and a socket slot the request took is freed when the upgrade does not complete.
 */
export function guardUpgradeListener(listener: UpgradeListener): UpgradeListener {
  return (request, socket, head) => {
    socket.on('error', ignoreSocketError);
    if (!upgradeRequestAcceptable(request)) {
      socket.end(BAD_REQUEST);
      return;
    }
    // The upgrade completes (or does not) within the listener: a socket slot it took and did not hand to a socket
    // is freed once it settles.
    const releaseSlot = () => webSocketSubjectSlots.releaseUnattached(request);
    try {
      Promise.resolve(listener(request, socket, head))
        .catch((error: unknown) => closeFailedUpgrade(socket, error))
        .finally(releaseSlot);
    } catch (error) {
      closeFailedUpgrade(socket, error);
      releaseSlot();
    }
  };
}

function ignoreSocketError(): void {
  // A client that resets its socket mid-upgrade is gone; nothing to answer.
}

function closeFailedUpgrade(socket: Duplex, error: unknown): void {
  logger.warn('WebSocket upgrade failed', { error: error instanceof Error ? error.message : String(error) });
  socket.destroy();
}

/** injectWebSocket with every upgrade listener it adds guarded by guardUpgradeListener. */
export function guardWebSocketUpgrades(injectWebSocket: InjectWebSocket): InjectWebSocket {
  return (server: UpgradeServer) => {
    const emitter = server as unknown as EventEmitter;
    // The adapter only adds its upgrade listener to the server it is given.
    const guarded = {
      on(event: string | symbol, listener: (...args: unknown[]) => void) {
        emitter.on(event, event === 'upgrade' ? guardUpgradeListener(listener as UpgradeListener) : listener);
        return guarded;
      },
    };
    injectWebSocket(guarded as unknown as UpgradeServer);
  };
}
