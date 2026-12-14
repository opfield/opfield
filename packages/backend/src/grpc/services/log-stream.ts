import type { ServerDuplexStream } from '@grpc/grpc-js';
import { and, eq } from 'drizzle-orm';
import { nodes, proxyHosts } from '@/db/schema/index.js';
import { createChildLogger } from '@/lib/logger.js';
import { logRelay, NGINX_LOG_SUBSCRIBE_ACK_EVENT } from '@/modules/monitoring/log-relay.service.js';
import type { LogStreamControl, LogStreamMessage } from '../generated/types.js';
import { extractDaemonCertificateIdentity, normalizeCertificateSerial } from '../interceptors/auth.js';
import { matchEnrolledNodeCertificate } from '../node-certificate.js';
import type { GrpcServerDeps } from '../server.js';
import { handleStreamMessages } from '../stream-backpressure.js';
import { TokenBucket, weighsAtMost } from './daemon-message-bounds.js';

const logger = createChildLogger('GrpcLogStream');
const MAX_HOST_OWNERSHIP_CACHE_SIZE = 512;
const HOST_OWNERSHIP_CACHE_TTL_MS = 5_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Distinct hosts a log stream may name that its node does not serve before the stream is closed. */
export const MAX_UNKNOWN_HOST_IDS = 32;
/** Host lookups one log stream may wait on at once; entries beyond them are dropped. */
const MAX_HOST_LOOKUPS_IN_FLIGHT = 16;
/** Log entries a stream may send at once, and how many more per second (only watched hosts are streamed). */
const LOG_ENTRY_BURST = 5000;
const LOG_ENTRIES_PER_SECOND = 1000;
/** What one entry may weigh; nginx caps a request line far below this. */
export const LOG_ENTRY_MAX_WEIGHT = 64 * 1024;

type HostOwnershipCacheEntry = {
  allowed: boolean;
  expiresAt: number;
};

export function createLogStreamHandlers(deps: GrpcServerDeps) {
  return {
    StreamLogs(stream: ServerDuplexStream<LogStreamMessage, LogStreamControl>) {
      let nodeId: string | null = null;
      let closed = false;
      const clearAssociatedLogStream = () => {
        if (!nodeId) return;
        const connectedNode = deps.registry.getNode(nodeId);
        if (connectedNode?.logStream === stream) {
          connectedNode.logStream = null;
        }
      };

      stream.on('end', () => {
        closed = true;
        logger.debug('Log stream ended', { nodeId });
        clearAssociatedLogStream();
        stream.end();
      });

      stream.on('error', (err) => {
        closed = true;
        logger.warn('Log stream error', { nodeId, error: err.message });
        clearAssociatedLogStream();
      });

      void (async () => {
        // Identify the node from its authorized mTLS client certificate.
        const certIdentity = extractDaemonCertificateIdentity(stream as any);
        if (!certIdentity) {
          logger.warn('Log stream rejected: missing or unauthorized mTLS client certificate');
          stream.end();
          return;
        }
        const authenticatedNodeId = certIdentity.nodeId;
        nodeId = authenticatedNodeId;
        const initialConnectedNode = deps.registry.getNode(authenticatedNodeId);
        const initialConnectionId = initialConnectedNode?.connectionId;
        if (!initialConnectedNode || !initialConnectionId) {
          // A daemon opens its log stream right after it sent Register; the registration may not have finished
          // yet (every Opfield or daemon restart). The daemon opens it again, so this is not worth a warning.
          logger.debug('Log stream rejected: node is not connected yet', { nodeId });
          stream.end();
          return;
        }

        const [node] = await deps.db
          .select({
            certificateSerial: nodes.certificateSerial,
            certificateFingerprint: nodes.certificateFingerprint,
            pendingCertificateSerial: nodes.pendingCertificateSerial,
            pendingCertificateFingerprint: nodes.pendingCertificateFingerprint,
            status: nodes.status,
            type: nodes.type,
          })
          .from(nodes)
          .where(eq(nodes.id, authenticatedNodeId))
          .limit(1);

        if (!node || node.status === 'pending' || !node.certificateSerial) {
          logger.warn('Log stream rejected: node is not enrolled', { nodeId });
          stream.end();
          return;
        }
        // A staged renewal certificate is as valid as the current one until
        // the command stream promotes it.
        if (!matchEnrolledNodeCertificate(node, certIdentity)) {
          logger.warn('Log stream rejected: certificate does not match enrolled node', {
            nodeId,
            presentedSerial: certIdentity.serialNumber,
            storedSerial: normalizeCertificateSerial(node.certificateSerial),
          });
          stream.end();
          return;
        }
        if (closed) return;

        logger.debug('Log stream opened', { nodeId });

        // Associate the log stream with the connected node in the registry.
        const connectedNode = deps.registry.getNode(nodeId);
        if (!connectedNode || connectedNode.connectionId !== initialConnectionId) {
          logger.warn('Log stream rejected: node connection changed during authentication', { nodeId });
          stream.end();
          return;
        }
        if (closed) return;
        connectedNode.logStream = stream as any;
        logger.debug('Log stream associated with node', { nodeId });

        const hostOwnershipCache = new Map<string, HostOwnershipCacheEntry>();
        const lookups = new Map<string, Promise<boolean | undefined>>();
        const unknownHostIds = new Set<string>();
        const entryRate = new TokenBucket(LOG_ENTRY_BURST, LOG_ENTRIES_PER_SECOND);
        const warnedOnce = new Set<string>();
        const warnOnce = (key: string, message: string, details: Record<string, unknown>) => {
          if (warnedOnce.has(key) || warnedOnce.size >= MAX_UNKNOWN_HOST_IDS * 2) return;
          warnedOnce.add(key);
          logger.warn(message, { nodeId: authenticatedNodeId, ...details });
        };
        const isCurrentLogStream = () => !!nodeId && !closed && deps.registry.getNode(nodeId)?.logStream === stream;
        // A daemon names the hosts it serves; one that keeps naming others is not served any longer.
        const rejectHost = (hostId: string, message: string) => {
          warnOnce(`host:${hostId}`, message, { hostId: hostId.slice(0, 64) });
          if (unknownHostIds.has(hostId)) return;
          unknownHostIds.add(hostId);
          if (unknownHostIds.size >= MAX_UNKNOWN_HOST_IDS && !closed) {
            closed = true;
            logger.warn('Log stream closed: it named too many hosts the node does not serve', {
              nodeId: authenticatedNodeId,
            });
            clearAssociatedLogStream();
            stream.end();
          }
        };
        /** Whether the node serves the host; undefined while the stream already waits on its share of lookups. */
        const isHostOwnedByNode = async (hostId: string): Promise<boolean | undefined> => {
          if (!UUID_RE.test(hostId)) return false;
          const now = Date.now();
          const cached = hostOwnershipCache.get(hostId);
          if (cached && cached.expiresAt > now) return cached.allowed;
          if (cached) hostOwnershipCache.delete(hostId);
          const pending = lookups.get(hostId);
          if (pending) return pending;
          // Lookups wait on the database; a stream may hold only a few of them at once.
          if (lookups.size >= MAX_HOST_LOOKUPS_IN_FLIGHT) return undefined;
          const lookup = lookUpHost(hostId).finally(() => lookups.delete(hostId));
          lookups.set(hostId, lookup);
          return lookup;
        };
        const lookUpHost = async (hostId: string): Promise<boolean | undefined> => {
          const now = Date.now();
          if (hostOwnershipCache.size >= MAX_HOST_OWNERSHIP_CACHE_SIZE) hostOwnershipCache.clear();

          try {
            const rows = await deps.db
              .select({ id: proxyHosts.id })
              .from(proxyHosts)
              .where(and(eq(proxyHosts.id, hostId), eq(proxyHosts.nodeId, authenticatedNodeId)))
              .limit(1);
            const allowed = rows.length > 0;
            hostOwnershipCache.set(hostId, { allowed, expiresAt: now + HOST_OWNERSHIP_CACHE_TTL_MS });
            return allowed;
          } catch (error) {
            warnOnce('lookup-failed', 'Failed to verify nginx log host ownership', {
              hostId,
              error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
          }
        };

        const handleLogStreamMessage = async (msg: LogStreamMessage) => {
          if (!isCurrentLogStream()) {
            closed = true;
            stream.end();
            return;
          }
          if (msg.subscribeAck) {
            const hostId = msg.subscribeAck.hostId;
            const owned = await isHostOwnedByNode(hostId);
            if (!owned) {
              if (owned === false) rejectHost(hostId, 'Rejected nginx log subscribe ack for host not owned by node');
              return;
            }
            if (!isCurrentLogStream()) return;
            logger.debug('Log subscribe ack', { nodeId: authenticatedNodeId, hostId });
            logRelay.emit(NGINX_LOG_SUBSCRIBE_ACK_EVENT, { nodeId: authenticatedNodeId, hostId });
          } else if (msg.entry) {
            if (!entryRate.take()) {
              warnOnce('entry-rate', 'Dropped nginx log entries over the rate of a log stream', {});
              return;
            }
            if (!weighsAtMost(msg.entry, LOG_ENTRY_MAX_WEIGHT)) {
              warnOnce('entry-size', 'Dropped nginx log entries over their size', {});
              return;
            }
            const hostId = msg.entry.hostId;
            const owned = await isHostOwnedByNode(hostId);
            if (!owned) {
              if (owned === false) rejectHost(hostId, 'Rejected nginx log entry for host not owned by node');
              return;
            }
            if (!isCurrentLogStream()) return;
            // Relay log entry to SSE consumers via the in-memory relay.
            logRelay.emit('log', {
              nodeId: authenticatedNodeId,
              hostId,
              timestamp: msg.entry.timestamp,
              remoteAddr: msg.entry.remoteAddr,
              method: msg.entry.method,
              path: msg.entry.path,
              status: msg.entry.status,
              bodyBytesSent: msg.entry.bodyBytesSent,
              raw: msg.entry.raw,
              logType: msg.entry.logType || 'access',
              level: msg.entry.level || '',
            });
          }
        };

        // Read at the pace entries are handled (back-pressure), so waiting handlers cannot pile up.
        handleStreamMessages<LogStreamMessage>(stream, (msg) =>
          handleLogStreamMessage(msg).catch((error) => {
            logger.warn('Failed to handle nginx log stream message', {
              nodeId: authenticatedNodeId,
              error: error instanceof Error ? error.message : String(error),
            });
          })
        );
      })().catch((err) => {
        logger.error('Log stream authentication failed', { error: (err as Error).message });
        stream.end();
      });
    },
  };
}
