import { inArray } from 'drizzle-orm';
import type { DrizzleClient } from '@/db/client.js';
import { type DockerAvailabilityLeaseBallot, dockerAvailabilityLeaseState } from '@/db/schema/index.js';
import type { AvailabilityLeaseReport } from '@/grpc/generated/types.js';
import { decodeRelayV1Message } from '@/grpc/relay-proto.js';
import { compareLeaseBallots, decodeLeaseSignedBlock } from './lease-codec.js';

/**
 * Bounds of one lease report. A relay carries every lease policy of the fleet (up to 32 slots each); a daemon only the
 * policies it is a member or candidate of. A report beyond them is dropped whole.
 */
export const LEASE_REPORT_LIMITS = {
  acceptorViews: 8192,
  held: 1024,
  events: 1024,
  manifests: 4096,
  trustedPolicyKeyIds: 64,
  connectedMemberIds: 4096,
  /** Member, policy and holder ids, roles and kinds. */
  idLength: 128,
  /** Free text such as an event's fence reason. */
  textLength: 1024,
} as const;

/**
 * A ballot this much above the highest round stored for a key is refused, as acceptors refuse it (availabilitylease
 * maxBallotJump): honest rounds grow by one per round, a renewal every 5 s.
 */
export const LEASE_MAX_BALLOT_JUMP = 1n << 32n;

/** Voter reports older than this no longer corroborate a relay's view. */
export const LEASE_SIGHTING_TTL_MS = 60_000;
const LEASE_SIGHTING_KEYS = 65_536;

const UINT64_MAX = (1n << 64n) - 1n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uint64(value: string | undefined): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= UINT64_MAX ? parsed : null;
}

/** A ballot whose round and incarnation are canonical uint64 decimals and whose proposer id is bounded. */
export function wellFormedLeaseBallot(ballot: DockerAvailabilityLeaseBallot): boolean {
  return (
    uint64(ballot.round) !== null &&
    uint64(ballot.incarnation) !== null &&
    ballot.proposerId.length <= LEASE_REPORT_LIMITS.idLength
  );
}

/** Whether a reported ballot stays within LEASE_MAX_BALLOT_JUMP of the stored one (of 0 when none is stored). */
export function leaseBallotStepAllowed(
  candidate: DockerAvailabilityLeaseBallot,
  stored: DockerAvailabilityLeaseBallot | null | undefined
): boolean {
  const round = uint64(candidate.round);
  if (round === null || !wellFormedLeaseBallot(candidate)) return false;
  const known = (stored && uint64(stored.round)) ?? 0n;
  return round <= known || round - known <= LEASE_MAX_BALLOT_JUMP;
}

/**
 * The stored observation of a key as reports are measured against it. A record stored before reports were bounded
 * (2.13.10) may carry a ballot no report could bring today: one that is not a canonical ballot, or one more than
 * LEASE_MAX_BALLOT_JUMP above the ballot a voter majority reports for the key now (`supports`, one per reported
 * holder; null where the voters do not corroborate it). Such a ballot is read as none, so the voters' reports apply
 * again and the row takes their ballot at its next write. A stored ballot the voters are near, or one no voter
 * majority reports against, stays as it is: a live lease reads as before.
 */
export function leaseObservationInBounds<T extends { ballot: DockerAvailabilityLeaseBallot | null }>(
  stored: T | null,
  supports: Array<DockerAvailabilityLeaseBallot | null>
): T | null {
  if (!stored?.ballot) return stored;
  if (!wellFormedLeaseBallot(stored.ballot)) return { ...stored, ballot: null };
  const round = uint64(stored.ballot.round)!;
  const highest = supports.reduce<bigint | null>((max, support) => {
    const value = support && wellFormedLeaseBallot(support) ? uint64(support.round) : null;
    return value !== null && (max === null || value > max) ? value : max;
  }, null);
  return highest !== null && round > highest && round - highest > LEASE_MAX_BALLOT_JUMP
    ? { ...stored, ballot: null }
    : stored;
}

type Strings = Array<string | undefined | null>;

function tooLong(values: Strings, limit: number): boolean {
  return values.some((value) => typeof value === 'string' && value.length > limit);
}

/** Why a report is beyond LEASE_REPORT_LIMITS, or null when it is within them. */
export function leaseReportOversized(report: AvailabilityLeaseReport): string | null {
  const counts: Array<[string, unknown[] | undefined, number]> = [
    ['acceptor', report.acceptor, LEASE_REPORT_LIMITS.acceptorViews],
    ['held', report.held, LEASE_REPORT_LIMITS.held],
    ['events', report.events, LEASE_REPORT_LIMITS.events],
    ['manifests', report.manifests, LEASE_REPORT_LIMITS.manifests],
    ['trustedPolicyKeyIds', report.trustedPolicyKeyIds, LEASE_REPORT_LIMITS.trustedPolicyKeyIds],
    ['connectedMemberIds', report.connectedMemberIds, LEASE_REPORT_LIMITS.connectedMemberIds],
  ];
  for (const [name, list, limit] of counts) {
    if (Array.isArray(list) && list.length > limit) return `${name}: ${list.length} entries`;
  }
  const ballot = (value: { proposerId?: string } | null | undefined) => value?.proposerId;
  const ids: Strings = [report.memberId, ...(report.trustedPolicyKeyIds ?? []), ...(report.connectedMemberIds ?? [])];
  for (const view of report.acceptor ?? []) {
    ids.push(view.policyId, view.state, view.holderId, view.reservedFor, view.gateHolderId);
    ids.push(ballot(view.promised), ballot(view.committed), ballot(view.gateBallot), ballot(view.accepted));
  }
  for (const held of report.held ?? []) ids.push(held.policyId, held.role, held.placementId, ballot(held.ballot));
  for (const event of report.events ?? [])
    ids.push(event.kind, event.policyId, event.successorId, ballot(event.ballot));
  for (const ack of report.manifests ?? []) ids.push(ack.policyId);
  if (tooLong(ids, LEASE_REPORT_LIMITS.idLength)) return 'an id is too long';
  const texts: Strings = [
    ...(report.events ?? []).map((event) => event.reason),
    ...(report.acceptor ?? []).flatMap((view) => [view.stateHash, view.committedStateHash]),
  ];
  return tooLong(texts, LEASE_REPORT_LIMITS.textLength) ? 'a text field is too long' : null;
}

/** Who takes part in a lease policy, from its published manifest and voter sets. */
export interface LeasePolicyVoting {
  /** Every member the manifest lists (voters and non-voting relays) and every voter of its quorum sets. */
  members: ReadonlySet<string>;
  quorumSets: string[][];
}

const manifestMembers = new Map<string, { block: string; ids: string[] }>();

function membersOfManifest(policyId: string, block: string | null): string[] {
  if (!block) return [];
  const cached = manifestMembers.get(policyId);
  if (cached?.block === block) return cached.ids;
  let ids: string[] = [];
  try {
    const manifest = decodeRelayV1Message(
      'LeaseManifest',
      decodeLeaseSignedBlock(Buffer.from(block, 'base64')).payload
    );
    ids = ((manifest as { members?: Array<{ id?: string }> }).members ?? []).flatMap((member) =>
      member.id ? [member.id] : []
    );
  } catch {
    ids = [];
  }
  if (manifestMembers.size >= 4096) manifestMembers.clear();
  manifestMembers.set(policyId, { block, ids });
  return ids;
}

/** Membership and voters of the lease policies a report names; policies Opfield does not know are absent. */
export async function loadLeasePolicyVoting(
  db: DrizzleClient,
  policyIds: Iterable<string>
): Promise<Map<string, LeasePolicyVoting>> {
  const ids = [...new Set(policyIds)].filter((id) => UUID.test(id));
  const voting = new Map<string, LeasePolicyVoting>();
  if (ids.length === 0) return voting;
  const rows = await db
    .select({
      policyId: dockerAvailabilityLeaseState.policyId,
      quorumSets: dockerAvailabilityLeaseState.quorumSets,
      manifestBlock: dockerAvailabilityLeaseState.manifestBlock,
    })
    .from(dockerAvailabilityLeaseState)
    .where(inArray(dockerAvailabilityLeaseState.policyId, ids));
  for (const row of rows) {
    const quorumSets = (row.quorumSets ?? []).filter((set) => Array.isArray(set) && set.length > 0);
    const members = new Set([...membersOfManifest(row.policyId, row.manifestBlock), ...quorumSets.flat()]);
    voting.set(row.policyId, { members, quorumSets });
  }
  return voting;
}

export function isLeaseVoter(voting: LeasePolicyVoting | undefined, memberId: string): boolean {
  return Boolean(voting?.quorumSets.some((set) => set.includes(memberId)));
}

interface Sighting {
  holderId: string;
  ballot: DockerAvailabilityLeaseBallot;
  at: number;
}

/**
 * The holder each voter of a key reported last: a daemon's own held key, a daemon's or voting relay's acceptor view.
 * A relay's view that would move the stored holder or raise its ballot applies only as far as these corroborate it.
 */
export class LeaseVoterSightings {
  private readonly keys = new Map<string, Map<string, Sighting>>();

  record(key: string, voterId: string, holderId: string, ballot: DockerAvailabilityLeaseBallot, now: number): void {
    const voters = this.keys.get(key) ?? new Map<string, Sighting>();
    voters.set(voterId, { holderId, ballot, at: now });
    this.keys.set(key, voters);
    // Keys of deleted policies are forgotten oldest first.
    if (this.keys.size > LEASE_SIGHTING_KEYS) this.keys.delete(this.keys.keys().next().value!);
    for (const [id, sighting] of voters) if (now - sighting.at > LEASE_SIGHTING_TTL_MS) voters.delete(id);
  }

  /**
   * The highest ballot of holderId that a majority of every quorum set reported within LEASE_SIGHTING_TTL_MS: in each
   * set the ballot a majority reached, the lowest of those across sets. Null when some set has no such majority.
   */
  corroborated(
    key: string,
    holderId: string,
    quorumSets: string[][],
    now: number
  ): DockerAvailabilityLeaseBallot | null {
    const voters = this.keys.get(key);
    if (!voters || quorumSets.length === 0) return null;
    let support: DockerAvailabilityLeaseBallot | null = null;
    for (const set of quorumSets) {
      const ballots = set
        .flatMap((id) => {
          const sighting = voters.get(id);
          return sighting && sighting.holderId === holderId && now - sighting.at <= LEASE_SIGHTING_TTL_MS
            ? [sighting.ballot]
            : [];
        })
        .sort((left, right) => compareLeaseBallots(right, left));
      const need = Math.floor(set.length / 2) + 1;
      if (ballots.length < need) return null;
      const reached = ballots[need - 1]!;
      if (!support || compareLeaseBallots(reached, support) < 0) support = reached;
    }
    return support;
  }
}

/**
 * Whether a relay's view of a key may name holderId at ballot: when it repeats the stored holder at or below the stored
 * ballot, or a majority of the voters reported that holder at that ballot or above. A relay is not a voter it can
 * stand in for: alone it never moves the holder or raises the stored ballot.
 */
export function relayLeaseViewCorroborated(
  candidate: { holderId: string; ballot: DockerAvailabilityLeaseBallot },
  stored: { holderId: string | null; ballot: DockerAvailabilityLeaseBallot | null } | null,
  support: DockerAvailabilityLeaseBallot | null
): boolean {
  if (stored?.holderId === candidate.holderId && compareLeaseBallots(candidate.ballot, stored.ballot) <= 0) return true;
  return support !== null && compareLeaseBallots(candidate.ballot, support) <= 0;
}

/**
 * The candidates of one key that may apply: no report raises the stored ballot by more than acceptors accept, and a
 * relay's view applies only as far as the voters corroborate it (support: the ballot a voter majority reported for a
 * holder).
 */
export function trustedLeaseCandidates<
  T extends { source: string; holderId: string; ballot: DockerAvailabilityLeaseBallot },
>(
  candidates: T[],
  stored: { holderId: string | null; ballot: DockerAvailabilityLeaseBallot | null } | null,
  support: (holderId: string) => DockerAvailabilityLeaseBallot | null
): T[] {
  return candidates.filter(
    (candidate) =>
      leaseBallotStepAllowed(candidate.ballot, stored?.ballot) &&
      (candidate.source !== 'relay' || relayLeaseViewCorroborated(candidate, stored, support(candidate.holderId)))
  );
}

/**
 * Runs one report of a sender at a time. A report that arrives while another of the same sender is applied waits; a
 * newer one replaces it, and the replaced one is skipped.
 */
export class LatestReportQueue {
  private readonly slots = new Map<string, { waiting: ((start: boolean) => void) | null }>();

  async run<T>(key: string, apply: () => Promise<T>, skipped: T): Promise<T> {
    const slot = this.slots.get(key);
    if (slot) {
      slot.waiting?.(false);
      const start = await new Promise<boolean>((resolve) => {
        slot.waiting = resolve;
      });
      if (!start) return skipped;
    } else {
      this.slots.set(key, { waiting: null });
    }
    try {
      return await apply();
    } finally {
      const current = this.slots.get(key)!;
      const next = current.waiting;
      current.waiting = null;
      if (next) next(true);
      else this.slots.delete(key);
    }
  }
}
