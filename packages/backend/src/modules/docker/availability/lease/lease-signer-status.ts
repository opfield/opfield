import { and, eq, gt, inArray, isNotNull, ne } from 'drizzle-orm';
import type { DrizzleExecutor } from '@/db/client.js';
import { availabilityLeaseMembers, dockerAvailabilityLeaseState, relayPolicySigningKeys } from '@/db/schema/index.js';
import { LEASE_TRUSTED_POLICY_KEY_STATUSES, MEMBER_REPORT_FRESH_MS } from './lease-constants.js';
import { loadLeaseCluster } from './lease-store.js';

/** At most this many member ids are listed; the count is always exact. */
const LISTED_MEMBERS = 50;

/**
 * Who signs the availability lease manifests and whether the participants can verify it (A14). Key ids and member ids
 * only: no key material.
 */
export interface AvailabilityLeaseSigningView {
  /** The policy key lease manifests are signed with; null before the first lease policy. */
  signingKeyId: string | null;
  /** Its relay policy key status; null when the key row is gone. */
  signingKeyStatus: 'pending' | 'active' | 'verification_only' | 'retired' | null;
  /** The key is still handed to every daemon and relay as trusted, so a participant without history can verify it. */
  signingKeyInVerification: boolean;
  /** Policies in lease mode (or entering or leaving it) with a published manifest. */
  leasePolicies: number;
  /** Docker daemons and relays whose lease report is fresh. */
  reportingMembers: number;
  /** Of those, the ones whose report does not list the signing key: they cannot verify the manifests. */
  untrustingMembers: number;
  untrustingMemberIds: string[];
  /** Nothing to watch, or the key is in verification and every reporting member trusts it. */
  healthy: boolean;
}

export async function loadLeaseSigningView(db: DrizzleExecutor, now: Date): Promise<AvailabilityLeaseSigningView> {
  const cluster = await loadLeaseCluster(db);
  const signingKeyId = cluster?.signingKeyId ?? null;
  const [[key], policies, members] = await Promise.all([
    signingKeyId
      ? db
          .select({ status: relayPolicySigningKeys.status })
          .from(relayPolicySigningKeys)
          .where(eq(relayPolicySigningKeys.keyId, signingKeyId))
          .limit(1)
      : Promise.resolve([]),
    db
      .select({ policyId: dockerAvailabilityLeaseState.policyId })
      .from(dockerAvailabilityLeaseState)
      .where(
        and(ne(dockerAvailabilityLeaseState.mode, 'legacy'), isNotNull(dockerAvailabilityLeaseState.manifestBlock))
      ),
    // nginx daemons only observe: their reports carry no key ids.
    db
      .select({ memberId: availabilityLeaseMembers.memberId, trustedKeyIds: availabilityLeaseMembers.trustedKeyIds })
      .from(availabilityLeaseMembers)
      .where(
        and(
          inArray(availabilityLeaseMembers.kind, ['docker', 'relay']),
          gt(availabilityLeaseMembers.reportedAt, new Date(now.getTime() - MEMBER_REPORT_FRESH_MS))
        )
      ),
  ]);
  const signingKeyStatus = key?.status ?? null;
  const signingKeyInVerification =
    signingKeyStatus !== null && (LEASE_TRUSTED_POLICY_KEY_STATUSES as readonly string[]).includes(signingKeyStatus);
  const untrusting = signingKeyId
    ? members
        .filter((member) => !member.trustedKeyIds.includes(signingKeyId))
        .map((member) => member.memberId)
        .sort()
    : [];
  const leasePolicies = policies.length;
  return {
    signingKeyId,
    signingKeyStatus,
    signingKeyInVerification,
    leasePolicies,
    reportingMembers: members.length,
    untrustingMembers: untrusting.length,
    untrustingMemberIds: untrusting.slice(0, LISTED_MEMBERS),
    healthy: leasePolicies === 0 || (signingKeyInVerification && untrusting.length === 0),
  };
}
