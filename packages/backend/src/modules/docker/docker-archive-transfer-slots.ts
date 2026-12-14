import { AppError } from '@/middleware/error-handler.js';

/**
 * Volume exports and container archive downloads read a whole volume or image from a node. Only a few run at a time:
 * one per node and a few in total, and only one at a time through the old buffered volume export, which holds the
 * whole archive in memory. A transfer past a limit is refused with 429 and can be tried again once one has finished.
 */
export const DOCKER_ARCHIVE_TRANSFERS_PER_NODE = 1;
export const DOCKER_ARCHIVE_TRANSFERS_TOTAL = 3;
export const DOCKER_BUFFERED_ARCHIVE_TRANSFERS_TOTAL = 1;

const perNode = new Map<string, number>();
let total = 0;
let buffered = 0;

function busy(message: string): AppError {
  return new AppError(429, 'DOCKER_ARCHIVE_TRANSFER_BUSY', message);
}

/**
 * Takes a transfer slot for `nodeId` or refuses with 429. `buffered`: the transfer holds the whole archive in memory.
 * The returned release frees the slot; calling it again does nothing.
 */
export function acquireDockerArchiveTransferSlot(nodeId: string, options: { buffered?: boolean } = {}): () => void {
  if ((perNode.get(nodeId) ?? 0) >= DOCKER_ARCHIVE_TRANSFERS_PER_NODE) {
    throw busy('Another export or archive download is running on this node; try again when it has finished');
  }
  if (
    total >= DOCKER_ARCHIVE_TRANSFERS_TOTAL ||
    (options.buffered && buffered >= DOCKER_BUFFERED_ARCHIVE_TRANSFERS_TOTAL)
  ) {
    throw busy('Too many exports and archive downloads are running; try again when one has finished');
  }
  perNode.set(nodeId, (perNode.get(nodeId) ?? 0) + 1);
  total += 1;
  if (options.buffered) buffered += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (perNode.get(nodeId) ?? 1) - 1;
    if (remaining > 0) perNode.set(nodeId, remaining);
    else perNode.delete(nodeId);
    total -= 1;
    if (options.buffered) buffered -= 1;
  };
}

export function activeDockerArchiveTransfers(): { total: number; buffered: number } {
  return { total, buffered };
}
