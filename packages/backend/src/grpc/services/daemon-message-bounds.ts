import { createChildLogger } from '@/lib/logger.js';
import type { DaemonMessage } from '../generated/types.js';

const logger = createChildLogger('DaemonMessageBounds');

/** What one decoded report may weigh (string characters and bytes, 8 per scalar, list item and field name). */
export const REPORT_MAX_WEIGHT = 4 * 1024 * 1024;
/** A health report lists every container of a node (about 700 per container); its lists are cut after this check. */
export const HEALTH_REPORT_MAX_WEIGHT = 16 * 1024 * 1024;
/** What one daemon log entry may weigh; a larger entry is dropped. */
export const DAEMON_LOG_ENTRY_MAX_WEIGHT = 16 * 1024;
/** Items kept of a list in a health or relay runtime report. */
export const REPORT_LIST_MAX_ITEMS = 1024;
/** Items kept of the lists that grow with the fleet (containers, links, endpoints, lease keys). */
export const REPORT_LARGE_LIST_MAX_ITEMS = 4096;
/** Characters kept of a string in a health or relay runtime report. */
export const REPORT_STRING_MAX_CHARS = 4096;

const LARGE_LISTS = new Set([
  'containerStats',
  'managedLinks',
  'relayStreams',
  'assignmentTunnels',
  'availabilityMembers',
  'manifests',
  'held',
  'acceptor',
  'connectedMemberIds',
]);

type BoundedKind =
  | 'healthReport'
  | 'statsReport'
  | 'relayRuntimeStatus'
  | 'dockerRuntimeStatus'
  | 'dockerBuildEvent'
  | 'daemonLog';

interface KindBounds {
  maxWeight: number;
  /** Lists and strings of the report are cut to the caps above. */
  trimmed: boolean;
  /** Messages a daemon may send at once, and how many more per second. */
  burst: number;
  perSecond: number;
}

/**
 * Bounds per message kind. Daemons report health and runtime state every few seconds and log in bursts; command
 * results, exec output and the registration are not bounded here (the receive limit of the stream bounds them).
 */
export const DAEMON_MESSAGE_BOUNDS: Readonly<Record<BoundedKind, KindBounds>> = {
  healthReport: { maxWeight: HEALTH_REPORT_MAX_WEIGHT, trimmed: true, burst: 20, perSecond: 2 },
  statsReport: { maxWeight: REPORT_MAX_WEIGHT, trimmed: false, burst: 20, perSecond: 2 },
  relayRuntimeStatus: { maxWeight: REPORT_MAX_WEIGHT, trimmed: true, burst: 20, perSecond: 2 },
  dockerRuntimeStatus: { maxWeight: REPORT_MAX_WEIGHT, trimmed: false, burst: 50, perSecond: 5 },
  // Heartbeats and status changes of builds: they keep a build's lease, so log chunks never take their share.
  dockerBuildEvent: { maxWeight: REPORT_MAX_WEIGHT, trimmed: false, burst: 100, perSecond: 20 },
  daemonLog: { maxWeight: DAEMON_LOG_ENTRY_MAX_WEIGHT, trimmed: false, burst: 500, perSecond: 100 },
};

/** Log chunks of builds (status "log"), in a bucket of their own. */
export const DOCKER_BUILD_LOG_RATE = { burst: 200, perSecond: 50 } as const;

const BOUNDED_KINDS = Object.keys(DAEMON_MESSAGE_BOUNDS) as BoundedKind[];

type BucketKey = BoundedKind | 'dockerBuildLog';

function bucketKeyOf(kind: BoundedKind, message: DaemonMessage): BucketKey {
  return kind === 'dockerBuildEvent' && message.dockerBuildEvent?.status === 'log' ? 'dockerBuildLog' : kind;
}

/** Weight left of `remaining` after `value`; negative once it is spent (the walk stops there). */
function weigh(value: unknown, remaining: number): number {
  if (remaining < 0) return remaining;
  if (typeof value === 'string') return remaining - value.length;
  if (value instanceof Uint8Array) return remaining - value.byteLength;
  if (Array.isArray(value)) {
    let left = remaining - 8;
    for (const item of value) {
      left = weigh(item, left - 8);
      if (left < 0) return left;
    }
    return left;
  }
  if (value !== null && typeof value === 'object') {
    let left = remaining - 8;
    for (const key in value) {
      left = weigh((value as Record<string, unknown>)[key], left - key.length - 8);
      if (left < 0) return left;
    }
    return left;
  }
  return remaining - 8;
}

/** Weight left of `remaining` after a decoded message; negative once it is spent. */
export function weightLeft(value: unknown, remaining: number): number {
  return weigh(value, remaining);
}

/** Whether a decoded message weighs at most `maxWeight`. */
export function weighsAtMost(value: unknown, maxWeight: number): boolean {
  return weigh(value, maxWeight) >= 0;
}

/** Cuts the lists and strings of a decoded report to their caps, in place. */
export function trimReport<T>(value: T, field = ''): T {
  if (typeof value === 'string') {
    return (value.length > REPORT_STRING_MAX_CHARS ? value.slice(0, REPORT_STRING_MAX_CHARS) : value) as T;
  }
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    const cap = LARGE_LISTS.has(field) ? REPORT_LARGE_LIST_MAX_ITEMS : REPORT_LIST_MAX_ITEMS;
    if (value.length > cap) value.length = cap;
    for (let index = 0; index < value.length; index += 1) value[index] = trimReport(value[index], field);
    return value;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key in record) record[key] = trimReport(record[key], key);
  }
  return value;
}

/** A token bucket: `burst` takes at once, refilled at `perSecond`. */
export class TokenBucket {
  private tokens: number;
  private refilledAt: number;

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
    private readonly now: () => number = Date.now
  ) {
    this.tokens = burst;
    this.refilledAt = now();
  }

  take(): boolean {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.refilledAt) / 1000) * this.perSecond);
    this.refilledAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export type DaemonMessageVerdict =
  | { accepted: true; message: DaemonMessage }
  | { accepted: false; kind: BoundedKind; reason: 'too_large' | 'too_frequent' };

/**
 * Bounds what one daemon stream may make the backend hold and write: a report over its weight is dropped, the
 * lists and strings of health and relay runtime reports are cut to their caps, and each kind has a token bucket
 * per stream (each accepted report is a database write or a log line held in memory).
 */
export function createDaemonMessageGate(
  context: () => Record<string, unknown> = () => ({}),
  now: () => number = Date.now
) {
  const buckets = new Map<BucketKey, TokenBucket>();
  const warned = new Set<string>();
  const drop = (kind: BoundedKind, reason: 'too_large' | 'too_frequent'): DaemonMessageVerdict => {
    // Once per kind and reason and stream: a flood of dropped messages must not become a flood of log lines.
    if (!warned.has(`${kind}:${reason}`)) {
      warned.add(`${kind}:${reason}`);
      logger.warn('Dropped daemon messages over their bound', { ...context(), kind, reason });
    }
    return { accepted: false, kind, reason };
  };
  const bucketOf = (key: BucketKey) => {
    let bucket = buckets.get(key);
    if (!bucket) {
      const rate = key === 'dockerBuildLog' ? DOCKER_BUILD_LOG_RATE : DAEMON_MESSAGE_BOUNDS[key];
      bucket = new TokenBucket(rate.burst, rate.perSecond, now);
      buckets.set(key, bucket);
    }
    return bucket;
  };
  return (message: DaemonMessage): DaemonMessageVerdict => {
    for (const kind of BOUNDED_KINDS) {
      const content = message[kind];
      if (!content) continue;
      const bounds = DAEMON_MESSAGE_BOUNDS[kind];
      if (!weighsAtMost(content, bounds.maxWeight)) return drop(kind, 'too_large');
      if (!bucketOf(bucketKeyOf(kind, message)).take()) return drop(kind, 'too_frequent');
      if (bounds.trimmed) trimReport(content);
    }
    return { accepted: true, message };
  };
}
