import type { WSContext } from 'hono/ws';

/** After the close frame the socket is cut this soon, without waiting for the peer's close frame. */
export const WEBSOCKET_CLOSE_GRACE_MS = 1_000;

/**
 * Sends the close frame, stops reading the socket at once and cuts it after WEBSOCKET_CLOSE_GRACE_MS: a peer that
 * keeps sending instead of answering the close frame gets nothing more read. The caller marks its own state closed so
 * that anything already read is not processed.
 */
export function closeAndCut(ws: WSContext, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    /* ignore */
  }
  const raw = ws.raw as { pause?: () => void; terminate?: () => void } | undefined;
  try {
    raw?.pause?.();
  } catch {
    /* ignore */
  }
  if (typeof raw?.terminate !== 'function') return;
  const timer = setTimeout(() => {
    try {
      raw.terminate?.();
    } catch {
      /* ignore */
    }
  }, WEBSOCKET_CLOSE_GRACE_MS);
  timer.unref?.();
}
