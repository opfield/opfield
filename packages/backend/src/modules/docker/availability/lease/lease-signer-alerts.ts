import type { NotificationEvaluatorService } from '@/modules/notifications/notification-evaluator.service.js';
import type { AvailabilityLeaseSigningView } from './lease-signer-status.js';

/** Opfield alert events (category opfield) of the availability lease signing key. */
export const LEASE_SIGNER_OUT_OF_VERIFICATION = 'lease_signer.out_of_verification';
export const LEASE_SIGNER_UNTRUSTED = 'lease_signer.untrusted';

/** How often the signing view is observed. */
export const LEASE_SIGNER_CHECK_MS = 60_000;

export const LEASE_SIGNER_RESOURCE = {
  type: 'opfield',
  id: 'opfield-availability-lease-signer',
  name: 'Availability lease signing key',
} as const;
export const LEASE_SIGNER_TRUST_RESOURCE = {
  type: 'opfield',
  id: 'opfield-availability-lease-trust',
  name: 'Availability lease members',
} as const;

/**
 * Hands the lease signing view to the alert evaluator. Two stateful events, each resolving on its own once the view is
 * clean: the signing key is no longer handed to participants as trusted, and reporting members do not trust the
 * signing key. How long a condition must last before it fires is the rule's duration.
 */
export async function observeLeaseSigning(
  evaluator: Pick<NotificationEvaluatorService, 'observeStatefulEvent'>,
  view: AvailabilityLeaseSigningView
): Promise<void> {
  const watched = view.leasePolicies > 0 && view.signingKeyId !== null;
  await evaluator.observeStatefulEvent(
    'opfield',
    watched && !view.signingKeyInVerification ? LEASE_SIGNER_OUT_OF_VERIFICATION : 'ok',
    LEASE_SIGNER_RESOURCE,
    { signing_key_id: view.signingKeyId ?? '', key_status: view.signingKeyStatus ?? 'missing' },
    [LEASE_SIGNER_OUT_OF_VERIFICATION],
    LEASE_SIGNER_CHECK_MS
  );
  await evaluator.observeStatefulEvent(
    'opfield',
    watched && view.untrustingMembers > 0 ? LEASE_SIGNER_UNTRUSTED : 'ok',
    LEASE_SIGNER_TRUST_RESOURCE,
    {
      signing_key_id: view.signingKeyId ?? '',
      untrusting_members: view.untrustingMembers,
      member_ids: view.untrustingMemberIds.join(', '),
    },
    [LEASE_SIGNER_UNTRUSTED],
    LEASE_SIGNER_CHECK_MS
  );
}
