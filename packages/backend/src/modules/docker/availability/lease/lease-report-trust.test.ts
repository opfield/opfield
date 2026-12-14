import { describe, expect, it } from 'vitest';
import type { AvailabilityLeaseKeyView, AvailabilityLeaseReport } from '@/grpc/generated/types.js';
import {
  LatestReportQueue,
  LEASE_REPORT_LIMITS,
  LEASE_SIGHTING_TTL_MS,
  LeaseVoterSightings,
  leaseBallotStepAllowed,
  leaseObservationInBounds,
  leaseReportOversized,
  trustedLeaseCandidates,
} from './lease-report-trust.js';

const ballot = (round: string, proposerId: string) => ({ round, incarnation: '1', proposerId });
const TOP = '18446744073709551615';

const report = (extra: Partial<AvailabilityLeaseReport> = {}): AvailabilityLeaseReport => ({
  memberId: 'relay-1',
  identityPublicKey: Buffer.alloc(0),
  incarnation: '1',
  epoch: '1',
  trustedPolicyKeyIds: [],
  manifests: [],
  held: [],
  acceptor: [],
  acceptorAbstaining: false,
  watchdogReady: true,
  events: [],
  leaseRevision: '0',
  ...extra,
});

const view = (index: number): AvailabilityLeaseKeyView => ({
  policyId: `policy-${index}`,
  slot: 0,
  state: 'held',
  holderId: 'node-1',
  reservedFor: '',
  epoch: '1',
  manifestVersion: '1',
  gateOpen: false,
});

describe('lease report bounds', () => {
  it('refuses a ballot far above the stored one, or malformed, and allows ordinary steps', () => {
    expect(leaseBallotStepAllowed(ballot(TOP, 'n'), null)).toBe(false);
    expect(leaseBallotStepAllowed(ballot(TOP, 'n'), ballot('10', 'n'))).toBe(false);
    expect(leaseBallotStepAllowed(ballot('4294967306', 'n'), ballot('10', 'n'))).toBe(true);
    expect(leaseBallotStepAllowed(ballot('4294967307', 'n'), ballot('10', 'n'))).toBe(false);
    expect(leaseBallotStepAllowed(ballot('11', 'n'), ballot('10', 'n'))).toBe(true);
    expect(leaseBallotStepAllowed(ballot('3', 'n'), ballot('10', 'n'))).toBe(true);
    expect(leaseBallotStepAllowed(ballot('18446744073709551616', 'n'), ballot(TOP, 'n'))).toBe(false);
    expect(leaseBallotStepAllowed(ballot('012', 'n'), null)).toBe(false);
    expect(leaseBallotStepAllowed({ round: '12', incarnation: '-1', proposerId: 'n' }, null)).toBe(false);
  });

  it('drops reports with too many views or overlong ids and keeps ordinary ones', () => {
    expect(leaseReportOversized(report({ acceptor: [view(1), view(2)] }))).toBeNull();
    const views = Array.from({ length: LEASE_REPORT_LIMITS.acceptorViews + 1 }, (_, index) => view(index));
    expect(leaseReportOversized(report({ acceptor: views }))).toMatch(/^acceptor/);
    expect(leaseReportOversized(report({ connectedMemberIds: ['x'.repeat(LEASE_REPORT_LIMITS.idLength + 1)] }))).toBe(
      'an id is too long'
    );
    const long = { ...view(1), holderId: 'h'.repeat(LEASE_REPORT_LIMITS.idLength + 1) };
    expect(leaseReportOversized(report({ acceptor: [long] }))).toBe('an id is too long');
  });
});

describe('relay lease views', () => {
  const quorum = [['n1', 'n2', 'n3']];
  const stored = { holderId: 'n1', ballot: ballot('7', 'n1') };
  const relayView = (holderId: string, round: string) => ({
    holderId,
    ballot: ballot(round, holderId),
    source: 'relay' as const,
  });

  it('does not let a relay that no voter backs name another holder or raise the stored ballot', () => {
    const sightings = new LeaseVoterSightings();
    sightings.record('p/0', 'n1', 'n1', ballot('7', 'n1'), 0);
    const support = (holderId: string) => sightings.corroborated('p/0', holderId, quorum, 1_000);
    expect(trustedLeaseCandidates([relayView('n2', TOP)], stored, support)).toEqual([]);
    expect(trustedLeaseCandidates([relayView('n2', '8')], stored, support)).toEqual([]);
    expect(trustedLeaseCandidates([relayView('n1', '9')], stored, support)).toEqual([]);
    // Repeating the stored holder at its ballot refreshes it.
    expect(trustedLeaseCandidates([relayView('n1', '7')], stored, support)).toHaveLength(1);
    // Daemon reports are not gated by sightings, only by the ballot step.
    const daemon = { holderId: 'n2', ballot: ballot('8', 'n2'), source: 'daemon' as const };
    expect(trustedLeaseCandidates([daemon, { ...daemon, ballot: ballot(TOP, 'n2') }], stored, support)).toEqual([
      daemon,
    ]);
  });

  it('applies a relay view up to the ballot a majority of every quorum set reported', () => {
    const sightings = new LeaseVoterSightings();
    sightings.record('p/0', 'n2', 'n2', ballot('9', 'n2'), 0);
    sightings.record('p/0', 'n3', 'n2', ballot('8', 'n2'), 0);
    sightings.record('p/0', 'relay-1', 'n2', ballot(TOP, 'n2'), 0);
    expect(sightings.corroborated('p/0', 'n2', quorum, 1_000)).toEqual(ballot('8', 'n2'));
    const support = (holderId: string) => sightings.corroborated('p/0', holderId, quorum, 1_000);
    expect(trustedLeaseCandidates([relayView('n2', '8')], stored, support)).toHaveLength(1);
    expect(trustedLeaseCandidates([relayView('n2', '9')], stored, support)).toEqual([]);
    // Joint voter sets: every set needs its own majority.
    expect(sightings.corroborated('p/0', 'n2', [...quorum, ['n4', 'n5', 'n6']], 1_000)).toBeNull();
    // Sightings expire.
    expect(sightings.corroborated('p/0', 'n2', quorum, LEASE_SIGHTING_TTL_MS + 1)).toBeNull();
  });
});

describe('LatestReportQueue', () => {
  it('applies one report of a sender at a time and replaces a waiting one by the next', async () => {
    const queue = new LatestReportQueue();
    const order: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = queue.run(
      'relay-1',
      async () => {
        order.push('first');
        await blocked;
        return 'first';
      },
      'skipped'
    );
    const step = (name: string) => async () => {
      order.push(name);
      return name;
    };
    const second = queue.run('relay-1', step('second'), 'skipped');
    const third = queue.run('relay-1', step('third'), 'skipped');
    const other = await queue.run('relay-2', step('other'), 'skipped');
    expect(other).toBe('other');
    expect(await second).toBe('skipped');
    release();
    expect(await Promise.all([first, third])).toEqual(['first', 'third']);
    expect(order).toEqual(['first', 'other', 'third']);
  });
});

describe('stored lease observations from before reports were bounded', () => {
  const stored = (round: string, holderId = 'node-1') => ({ holderId, ballot: ballot(round, holderId) });

  it('reads a stored ballot far above what the voters report now as none', () => {
    expect(leaseObservationInBounds(stored(TOP), [ballot('12', 'node-1')])).toEqual({
      holderId: 'node-1',
      ballot: null,
    });
    expect(leaseObservationInBounds(stored('4294967309'), [null, ballot('12', 'node-2')])).toEqual({
      holderId: 'node-1',
      ballot: null,
    });
  });

  it('reads a stored ballot that is no canonical ballot as none', () => {
    expect(leaseObservationInBounds(stored('012'), [])).toEqual({ holderId: 'node-1', ballot: null });
    expect(leaseObservationInBounds(stored('18446744073709551616'), [])).toEqual({ holderId: 'node-1', ballot: null });
    expect(
      leaseObservationInBounds(
        { holderId: 'node-1', ballot: { round: '5', incarnation: '1', proposerId: 'x'.repeat(129) } },
        []
      )
    ).toMatchObject({ ballot: null });
  });

  it('keeps a live lease as it is: a ballot near the voters, above them within bounds, or with no voter majority', () => {
    const live = stored('40');
    expect(leaseObservationInBounds(live, [ballot('38', 'node-1')])).toBe(live);
    expect(leaseObservationInBounds(stored('4294967306'), [ballot('10', 'node-1')])).toEqual(stored('4294967306'));
    // A lease whose rounds were pushed high long ago and run on from there is live too: its voters report it high.
    expect(leaseObservationInBounds(stored(TOP), [ballot('18446744073709551000', 'node-1')])).toEqual(stored(TOP));
    // Nothing to measure against: no voter majority reports the key.
    expect(leaseObservationInBounds(stored(TOP), [null])).toEqual(stored(TOP));
    expect(leaseObservationInBounds(stored(TOP), [])).toEqual(stored(TOP));
    expect(leaseObservationInBounds(null, [ballot('1', 'node-1')])).toBeNull();
    expect(leaseObservationInBounds({ holderId: null, ballot: null }, [ballot('1', 'node-1')])).toEqual({
      holderId: null,
      ballot: null,
    });
  });

  it("lets the voters' reports apply again once a far stored ballot is read as none", () => {
    const current = leaseObservationInBounds(stored(TOP), [ballot('12', 'node-1')]);
    const candidates = [{ source: 'daemon', holderId: 'node-1', ballot: ballot('13', 'node-1') }];
    expect(trustedLeaseCandidates(candidates, current, () => null)).toEqual(candidates);
  });
});
