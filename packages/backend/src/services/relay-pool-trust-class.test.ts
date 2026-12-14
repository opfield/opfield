import { describe, expect, it, vi } from 'vitest';
import type { relayInstances } from '@/db/schema/index.js';
import { AVAILABILITY_LEASE_CAPABILITY } from '@/modules/docker/availability/lease/lease-constants.js';
import { planRelays, RelayPoolService, relayCarriesWorkloads } from './relay-pool.service.js';

type RelayInstanceRow = typeof relayInstances.$inferSelect;

function relay(id: string, overrides: Partial<RelayInstanceRow> = {}): RelayInstanceRow {
  return {
    id,
    poolId: 'system',
    kind: id === 'relay-local' ? 'local' : 'remote',
    nodeId: id === 'relay-local' ? null : `node-${id}`,
    faultDomainId: `fd-${id}`,
    displayName: id,
    advertisedAddresses: [],
    servicePort: 9443,
    state: 'ready',
    manualDrainStartedAt: null,
    drainForcedAt: null,
    drainDeadlineAt: null,
    certificateIdentity: 'identity',
    certificateFingerprint: 'fingerprint',
    certificateExpiresAt: null,
    policySigningKeyId: null,
    policyPublicKeyFingerprint: null,
    buildVersion: null,
    protocolMajor: 1,
    capabilities: { protocolMajor: 1, features: ['relay_pool_v1', AVAILABILITY_LEASE_CAPABILITY] },
    appliedPolicyRevision: 1,
    policyExpiresAt: null,
    lastSeenAt: new Date(),
    health: { admissionState: 'ready' } as RelayInstanceRow['health'],
    desiredArtifact: null,
    trustClass: 'own',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as RelayInstanceRow;
}

const endpoints = Array.from({ length: 12 }, (_, index) => `endpoint-${index + 1}`);
const placedOn = (planned: ReturnType<typeof planRelays>) => planned.map(({ instance }) => instance.id).sort();

describe('relay trust classes', () => {
  it('counts every relay as own unless an admin marked it third-party', () => {
    expect(relayCarriesWorkloads(relay('relay-a'))).toBe(true);
    expect(relayCarriesWorkloads({ trustClass: 'own' })).toBe(true);
    expect(relayCarriesWorkloads({ trustClass: 'third_party' })).toBe(false);
  });

  it('places workload endpoints only on own relays', () => {
    const instances = [
      relay('relay-local'),
      relay('relay-a'),
      relay('relay-b', { trustClass: 'third_party' }),
      relay('relay-c'),
    ];
    for (const endpointId of endpoints) {
      const placed = placedOn(planRelays(endpointId, instances, 3, false, undefined, []));
      expect(placed, endpointId).not.toContain('relay-b');
      expect(placed, endpointId).toHaveLength(3);
    }
  });

  it('moves an endpoint off a relay that became third-party', () => {
    const instances = [relay('relay-local'), relay('relay-a', { trustClass: 'third_party' }), relay('relay-b')];
    const reference = [
      { relayInstanceId: 'relay-local', role: 'primary' },
      { relayInstanceId: 'relay-a', role: 'fallback' },
    ];
    for (const endpointId of endpoints) {
      expect(placedOn(planRelays(endpointId, instances, 2, false, undefined, reference)), endpointId).toEqual([
        'relay-b',
        'relay-local',
      ]);
    }
  });

  it('keeps availability members off third-party relays', () => {
    const instances = [relay('relay-local'), relay('relay-a', { trustClass: 'third_party' }), relay('relay-b')];
    for (const endpointId of endpoints) {
      expect(placedOn(planRelays(endpointId, instances, 2, false, undefined, [], true)), endpointId).not.toContain(
        'relay-a'
      );
    }
  });

  it('keeps the placement of a pool without third-party relays as it was', () => {
    const instances = [relay('relay-local'), relay('relay-a'), relay('relay-b')];
    const unmarked = instances.map((instance) => {
      const { trustClass: _trustClass, ...rest } = instance;
      return rest as RelayInstanceRow;
    });
    for (const endpointId of endpoints) {
      expect(placedOn(planRelays(endpointId, instances, 2, false, undefined, [])), endpointId).toEqual(
        placedOn(planRelays(endpointId, unmarked, 2, false, undefined, []))
      );
    }
  });
});

function trustClassService(current: { kind: string; trustClass: string } | undefined) {
  const updates: unknown[] = [];
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => (current ? [current] : []) }) }),
    }),
    update: () => ({
      set: (values: unknown) => {
        updates.push(values);
        return { where: () => ({ returning: async () => [{ id: 'relay-a', poolId: 'system' }] }) };
      },
    }),
  };
  const audit = { log: vi.fn().mockResolvedValue(undefined) };
  const events = { publish: vi.fn() };
  const service = Object.create(RelayPoolService.prototype) as RelayPoolService & Record<string, unknown>;
  Object.assign(service, { db, audit, events, reconcile: vi.fn().mockResolvedValue(undefined) });
  return { service, updates, audit, events };
}

describe('changing a relay trust class', () => {
  it('records who marked a relay third-party and replaces its endpoints', async () => {
    const { service, updates, audit, events } = trustClassService({ kind: 'remote', trustClass: 'own' });
    await service.setTrustClass('relay-a', 'third_party', 'user-1');
    expect(updates).toEqual([expect.objectContaining({ trustClass: 'third_party' })]);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        action: 'relay.instance.trust_class_changed',
        resourceId: 'relay-a',
        details: { trustClass: 'third_party', previousTrustClass: 'own' },
      })
    );
    expect(events.publish).toHaveBeenCalledWith('system.relay.health.changed', {
      poolId: 'system',
      instanceId: 'relay-a',
    });
    expect(service.reconcile).toHaveBeenCalledTimes(1);
  });

  it('leaves an unchanged trust class alone', async () => {
    const { service, updates, audit } = trustClassService({ kind: 'remote', trustClass: 'third_party' });
    await service.setTrustClass('relay-a', 'third_party', 'user-1');
    expect(updates).toEqual([]);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('keeps the local relay own', async () => {
    const { service, updates } = trustClassService({ kind: 'local', trustClass: 'own' });
    await expect(service.setTrustClass('relay-local', 'third_party', 'user-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'LOCAL_RELAY_TRUST_CLASS',
    });
    expect(updates).toEqual([]);
  });

  it('refuses an unknown relay', async () => {
    const { service } = trustClassService(undefined);
    await expect(service.setTrustClass('relay-x', 'own', 'user-1')).rejects.toMatchObject({
      statusCode: 404,
      code: 'RELAY_INSTANCE_NOT_FOUND',
    });
  });
});
