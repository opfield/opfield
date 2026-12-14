import { rateLimitAddress } from '@/middleware/rate-limit.js';

/**
 * Enrollment is anonymous until its token is checked, and the check costs database reads and a hash compare. Each
 * source address (an IPv6 one by its /64) gets a token bucket: a burst for a batch of nodes installed at once, then a
 * steady rate. Enrollments that come through a relay share the relay's bucket.
 */
export const ENROLLMENT_BURST = 60;
export const ENROLLMENT_REFILL_PER_SECOND = 1;
/** Sources tracked at once; the least recently seen is dropped first. */
export const ENROLLMENT_SOURCES_MAX = 10_000;
/** The longest hostname written to the log. */
export const ENROLLMENT_LOG_HOSTNAME_MAX = 255;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class EnrollmentSourceLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly burst = ENROLLMENT_BURST,
    private readonly refillPerSecond = ENROLLMENT_REFILL_PER_SECOND,
    private readonly maxSources = ENROLLMENT_SOURCES_MAX
  ) {}

  /** Takes one enrollment of `source`; false when its bucket is empty. */
  take(source: string, now = Date.now()): boolean {
    const previous = this.buckets.get(source);
    const tokens = previous
      ? Math.min(this.burst, previous.tokens + ((now - previous.updatedAt) / 1000) * this.refillPerSecond)
      : this.burst;
    if (previous) this.buckets.delete(source);
    else if (this.buckets.size >= this.maxSources) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    // Re-inserted last: the first entry is always the least recently seen source.
    if (tokens < 1) {
      this.buckets.set(source, { tokens, updatedAt: now });
      return false;
    }
    this.buckets.set(source, { tokens: tokens - 1, updatedAt: now });
    return true;
  }
}

/** The counter name of a gRPC peer (`1.2.3.4:5678`, `[::1]:5678`, `ipv6:[::1]:5678`). */
export function enrollmentSource(peer: string | undefined): string {
  let value = (peer ?? '').trim().replace(/^ipv[46]:/, '');
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1]!;
  else if ((value.match(/:/g) ?? []).length === 1) value = value.replace(/:\d+$/, '');
  return rateLimitAddress(value);
}

/** A hostname as it goes into the log: the daemon chooses it, so its length is bounded. */
export function loggedHostname(hostname: unknown): string {
  if (typeof hostname !== 'string') return '';
  return hostname.length > ENROLLMENT_LOG_HOSTNAME_MAX
    ? `${hostname.slice(0, ENROLLMENT_LOG_HOSTNAME_MAX)}… (${hostname.length} characters)`
    : hostname;
}
