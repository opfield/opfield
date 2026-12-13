import { eq } from 'drizzle-orm';
import type { DrizzleClient } from '@/db/client.js';
import { relayInstances } from '@/db/schema/index.js';
import { createChildLogger } from '@/lib/logger.js';
import { AppError } from '@/middleware/error-handler.js';
import type { AuditService } from '@/modules/audit/audit.service.js';
import { assertRelayEndpointFree } from './relay-endpoint-in-use.js';
import type { RelayPolicyService } from './relay-policy.service.js';
import { bumpRelayPolicyRevision } from './relay-policy-reconciler.js';
import { operatorRelayAddresses } from './relay-service-endpoint.js';
import type { SystemCAService } from './system-ca.service.js';

const logger = createChildLogger('RelayAdvertisedAddresses');

export interface RelayAdvertisedAddressesDeps {
  db: DrizzleClient;
  systemCA: Pick<SystemCAService, 'controlPlaneServerNames'>;
  policy: Pick<RelayPolicyService, 'refreshAllNodeGrantsIfDue'>;
  audit: Pick<AuditService, 'log'>;
}

/**
 * Sets the addresses daemons dial for a remote relay, and its server certificate names at its next renewal. Only an
 * operator sets them (here, or when creating the relay): a relay's runtime status never does, so a relay installed
 * again with another address keeps its listed ones until an operator confirms the new ones here.
 */
export async function setRelayAdvertisedAddresses(
  deps: RelayAdvertisedAddressesDeps,
  instanceId: string,
  requested: readonly string[],
  userId: string | null
): Promise<string[]> {
  const addresses = operatorRelayAddresses(requested, await deps.systemCA.controlPlaneServerNames());
  const [instance] = await deps.db.select().from(relayInstances).where(eq(relayInstances.id, instanceId)).limit(1);
  if (!instance) throw new AppError(404, 'RELAY_INSTANCE_NOT_FOUND', 'Relay instance not found');
  if (instance.kind !== 'remote' || !instance.nodeId) {
    throw new AppError(409, 'RELAY_ADDRESSES_UNSUPPORTED', 'Only an enrolled remote relay has addresses to change');
  }
  const unchanged =
    addresses.length === instance.advertisedAddresses.length &&
    addresses.every((address, index) => address === instance.advertisedAddresses[index]);
  if (unchanged) return addresses;
  await assertRelayEndpointFree(deps.db, addresses, instance.servicePort, {
    instanceId: instance.id,
    nodeId: instance.nodeId,
  });
  await deps.db.transaction(async (tx) => {
    await tx
      .update(relayInstances)
      .set({ advertisedAddresses: addresses, updatedAt: new Date() })
      .where(eq(relayInstances.id, instance.id));
    // Daemons hold the old addresses in their grant bundles: a new policy revision and bundles move them.
    await bumpRelayPolicyRevision(tx);
  });
  await deps.audit
    .log({
      userId,
      action: 'relay.instance.service_endpoint.change',
      resourceType: 'relay_instance',
      resourceId: instance.id,
      details: {
        servicePort: instance.servicePort,
        previousAdvertisedAddresses: instance.advertisedAddresses,
        advertisedAddresses: addresses,
        source: 'operator',
      },
    })
    .catch(() => undefined);
  await deps.policy.refreshAllNodeGrantsIfDue(true).catch((error) =>
    logger.warn('Relay addresses changed; daemon grant bundles follow on the next refresh', {
      instanceId: instance.id,
      error: error instanceof Error ? error.message : String(error),
    })
  );
  return addresses;
}
