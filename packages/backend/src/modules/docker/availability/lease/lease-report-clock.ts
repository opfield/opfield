import type { AvailabilityLeaseReport } from '@/grpc/generated/types.js';

export function toNumber(value: string | number | undefined | null): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function keyOf(policyId: string, slot: number): string {
  return `${policyId}/${slot}`;
}

/** A reported wall-clock time in Unix ms (int64 as a string or number); null when absent or zero. */
export function reportedTime(value: string | number | undefined | null): Date | null {
  const ms = Number(value ?? 0);
  return Number.isSafeInteger(ms) && ms > 0 ? new Date(ms) : null;
}

/**
 * A running voter hears the holder at least every renewal (5 s). One that first stores a new holder's commit within
 * three renewals of its own start may be catching up on a takeover that happened while it was down (stand run rc20
 * B-14: the local relay, restarted with Opfield, reported its first sighting 86 s after the takeover).
 */
export const LEASE_VOTER_RESTART_GRACE_MS = 15_000;

/**
 * When the reporter started: incarnations are raised to the start's wall clock in ms (A3, IncarnationFloor). Null for
 * a value that is not such a timestamp.
 */
export function reporterStartedAt(incarnation: string | number | undefined | null): Date | null {
  const started = reportedTime(incarnation);
  return started && started.getTime() >= Date.UTC(2020, 0, 1) ? started : null;
}

/**
 * N-15: how far a daemon's wall clock is from Opfield's, measured on the report itself: the daemon's clock when it
 * built the report against Opfield's when the report arrived. A VM resumed from suspend runs minutes behind until NTP
 * steps it (stand run rc20pre3 i: 101 s), and every time the daemon reports is on that clock.
 */
export interface LeaseReporterClock {
  /** The daemon's wall clock (Unix ms) from its health report; resolution one second. */
  healthTimestampMs?: number;
  /** Opfield's wall clock when the report arrived. */
  receivedAtMs: number;
}

/** Offsets up to this much are transit and clock resolution, not skew: times are taken as reported. */
export const LEASE_REPORTER_CLOCK_TOLERANCE_MS = 2_000;

/**
 * The reporter's clock offset (its clock minus Opfield's) in ms; null when the report arrived with a clock that cannot
 * be measured, so its reported times are not used (voters decide). Without a clock at all (a replayed report) the
 * times are taken as reported.
 */
export function leaseReporterClockOffset(
  report: Pick<AvailabilityLeaseReport, 'reportedAtUnixMs'>,
  clock: LeaseReporterClock | undefined
): number | null {
  if (!clock) return 0;
  const precise = Number(report.reportedAtUnixMs ?? 0);
  if (Number.isSafeInteger(precise) && precise > 0) return precise - clock.receivedAtMs;
  const coarse = Number(clock.healthTimestampMs ?? 0);
  // Whole seconds, truncated: the report was built up to a second after it.
  return Number.isSafeInteger(coarse) && coarse > 0 ? coarse + 500 - clock.receivedAtMs : null;
}

/** A time the reporter stated on its own clock, on Opfield's clock; null when the offset is unknown. */
export function onOpfieldClock(reported: Date | null, offsetMs: number | null): Date | null {
  if (!reported || offsetMs === null) return null;
  if (Math.abs(offsetMs) <= LEASE_REPORTER_CLOCK_TOLERANCE_MS) return reported;
  return new Date(reported.getTime() - offsetMs);
}

/** A voter's first sighting of the holder, unless it may only be the voter catching up after its own restart. */
export function voterSighting(since: Date | null, startedAt: Date | null): Date | null {
  if (!since) return null;
  if (startedAt && since.getTime() - startedAt.getTime() < LEASE_VOTER_RESTART_GRACE_MS) return null;
  return since;
}
