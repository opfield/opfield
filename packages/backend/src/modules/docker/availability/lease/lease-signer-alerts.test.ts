import { describe, expect, it, vi } from 'vitest';
import { NotificationEvaluatorService } from '@/modules/notifications/notification-evaluator.service.js';
import {
  LEASE_SIGNER_OUT_OF_VERIFICATION,
  LEASE_SIGNER_RESOURCE,
  LEASE_SIGNER_TRUST_RESOURCE,
  LEASE_SIGNER_UNTRUSTED,
  observeLeaseSigning,
} from './lease-signer-alerts.js';
import type { AvailabilityLeaseSigningView } from './lease-signer-status.js';

/** The built-in rules of both events against the real evaluator (windows aside: they need Redis). */
function setup() {
  const service = new NotificationEvaluatorService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined as never,
    {} as never
  );
  const internals = service as any;
  internals.getEventRules = async () =>
    [LEASE_SIGNER_OUT_OF_VERIFICATION, LEASE_SIGNER_UNTRUSTED].map((eventPattern) => ({
      id: eventPattern,
      category: 'opfield',
      eventPattern,
      resourceIds: [],
      durationSeconds: 0,
      resolveAfterSeconds: 0,
    }));
  const firing = new Map<string, { id: string }>();
  const fired = vi.fn(async (_rule: unknown, _type: string, resourceId: string, _name: string, details: unknown) => {
    firing.set(resourceId, { id: `state-${resourceId}` });
    return details;
  });
  const resolved = vi.fn(async (_stateId: string, _rule: unknown, _type: string, resourceId: string) => {
    firing.delete(resourceId);
  });
  internals.getActiveAlertState = async (_ruleId: string, _type: string, resourceId: string) =>
    firing.get(resourceId) ?? null;
  internals.fireAlert = fired;
  internals.resolveAlert = resolved;
  return { service, fired, resolved, firing };
}

const view = (overrides: Partial<AvailabilityLeaseSigningView>): AvailabilityLeaseSigningView => ({
  signingKeyId: 'k2',
  signingKeyStatus: 'active',
  signingKeyInVerification: true,
  leasePolicies: 1,
  reportingMembers: 4,
  untrustingMembers: 0,
  untrustingMemberIds: [],
  healthy: true,
  ...overrides,
});
const stuck = view({
  signingKeyId: 'k1',
  signingKeyStatus: 'retired',
  signingKeyInVerification: false,
  untrustingMembers: 2,
  untrustingMemberIds: ['node-a', 'relay-b'],
  healthy: false,
});

describe('availability lease signing alerts', () => {
  it('fire while the signing key is out of verification and reporting members do not trust it', async () => {
    const t = setup();
    await observeLeaseSigning(t.service, stuck);
    expect([...t.firing.keys()].sort()).toEqual([LEASE_SIGNER_RESOURCE.id, LEASE_SIGNER_TRUST_RESOURCE.id].sort());
    const details = t.fired.mock.calls.map((call) => (call[4] as { details: Record<string, unknown> }).details);
    expect(details[0]).toMatchObject({ signing_key_id: 'k1', key_status: 'retired' });
    expect(details[1]).toMatchObject({ signing_key_id: 'k1', untrusting_members: 2, member_ids: 'node-a, relay-b' });
  });

  it('resolve by themselves once the state is clean', async () => {
    const t = setup();
    await observeLeaseSigning(t.service, stuck);
    await observeLeaseSigning(t.service, view({}));
    expect(t.resolved).toHaveBeenCalledTimes(2);
    expect(t.firing.size).toBe(0);
  });

  it('stay quiet while no policy runs in lease mode', async () => {
    const t = setup();
    await observeLeaseSigning(t.service, { ...stuck, leasePolicies: 0 });
    expect(t.fired).not.toHaveBeenCalled();
  });
});
