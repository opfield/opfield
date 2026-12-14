import { container } from '@/container.js';
import { hasScope, hasScopeBase, hasScopeForCreation } from '@/lib/permissions.js';
import { AppError } from '@/middleware/error-handler.js';
import { assertNodeDomainDnsUpdateAccess } from '@/modules/domains/domain-dns-access.js';
import { SystemCAService } from '@/services/system-ca.service.js';
import { NodeFolderService } from './node-folders.service.js';
import type { CreateNodeInput, UpdateNodeInput } from './nodes.schemas.js';
import { NodesService } from './nodes.service.js';
import { assertRelayNodeAuthority } from './relay-node-authority.js';
import { reservedRelayServiceNameMessage, reservedRelayServiceNames } from './reserved-service-names.js';

/**
 * Node creation and edits shared by /api/nodes and the AI/MCP tools, so both
 * enforce the same destination and per-field permissions.
 */
export interface NodeActor {
  id: string;
  /** Effective scopes of the request (bounded for programmatic callers). */
  scopes: string[];
}

/** Refuses relay service addresses that name Opfield itself, including the names on its gRPC listener certificate. */
async function assertRelayServiceAddressesFree(input: CreateNodeInput): Promise<void> {
  if (input.type !== 'relay' || !input.serviceAddresses?.length) return;
  const controlPlaneNames = await container.resolve(SystemCAService).controlPlaneServerNames();
  const reserved = reservedRelayServiceNames(input.serviceAddresses, controlPlaneNames);
  if (reserved.length) {
    throw new AppError(400, 'RESERVED_SERVICE_ADDRESS', reservedRelayServiceNameMessage(reserved));
  }
}

export async function createNodeForActor(actor: NodeActor, input: CreateNodeInput, nodesService?: NodesService) {
  if (!hasScopeForCreation(actor.scopes, 'nodes:create', input.folderId)) {
    throw new AppError(403, 'FORBIDDEN', 'Missing nodes:create permission for the selected destination');
  }
  assertRelayNodeAuthority(actor.scopes, input.type);
  await assertRelayServiceAddressesFree(input);
  if (input.folderId) await container.resolve(NodeFolderService).assertFolderExists(input.folderId);
  const result = await (nodesService ?? container.resolve(NodesService)).create(input, actor.id);
  // The caller gets the token itself once; the stored selector and hash stay server-side, as on every other read.
  const { enrollmentTokenHash: _hash, enrollmentTokenSelector: _selector, ...node } = result.node;
  return { ...result, node };
}

/**
 * A new enrollment token decides which machine becomes the node, and that machine receives everything already bound
 * to it (routes and their TLS keys, ingress groups, pages). nodes:manage for the node allows it. nodes:create where
 * the node sits (broadly, on its folder, or the legacy per-node grant) allows it only for a node the actor created:
 * a creator finishes enrolling their own node, but cannot take over a pending node someone else prepared.
 */
export async function regenerateNodeEnrollmentTokenForActor(actor: NodeActor, id: string, nodesService?: NodesService) {
  const denied = () => new AppError(403, 'FORBIDDEN', `Missing required scope: nodes:create:${id}`);
  const service = nodesService ?? container.resolve(NodesService);
  if (hasScope(actor.scopes, `nodes:manage:${id}`)) {
    // A relay's new token enrolls a host into the Relay Pool.
    assertRelayNodeAuthority(actor.scopes, (await service.get(id)).type);
    return service.regenerateEnrollmentToken(id, actor.id);
  }
  // Without any creation grant the node is not even looked up, so its existence stays hidden.
  if (!hasScopeBase(actor.scopes, 'nodes:create')) throw denied();
  let folderId: string | null;
  let metadata: Record<string, unknown> | null;
  let type: string | null | undefined;
  try {
    ({ folderId, metadata, type } = await service.get(id));
  } catch (error) {
    if (!hasScope(actor.scopes, 'nodes:create')) throw denied();
    throw error;
  }
  if (!hasScopeForCreation(actor.scopes, 'nodes:create', folderId, id)) throw denied();
  assertRelayNodeAuthority(actor.scopes, type);
  // Nodes created before the creator was recorded need nodes:manage.
  if (metadata?.createdById !== actor.id) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Only the user who created this node, or a holder of nodes:manage for it, can issue a new enrollment token',
      { requiredScope: `nodes:manage:${id}` }
    );
  }
  return service.regenerateEnrollmentToken(id, actor.id);
}

export async function updateNodeForActor(
  actor: NodeActor,
  id: string,
  input: UpdateNodeInput,
  nodesService?: NodesService
) {
  const service = nodesService ?? container.resolve(NodesService);
  const scopes = actor.scopes;
  const serviceAddressesUpdateRequested =
    input.serviceAddresses !== undefined ||
    input.serviceAddress !== undefined ||
    input.secondaryServiceAddress !== undefined;
  // Authorization is per field, so a patch must carry at least one field: an empty
  // patch or a bare confirmDomainDnsUpdate would otherwise pass every check below.
  if (
    input.displayName === undefined &&
    input.appearanceColor === undefined &&
    input.builderSettings === undefined &&
    !serviceAddressesUpdateRequested
  ) {
    throw new AppError(400, 'NO_NODE_CHANGES', 'Provide at least one node field to update');
  }
  if (
    (input.displayName !== undefined || input.appearanceColor !== undefined) &&
    !hasScope(scopes, `nodes:manage:${id}`)
  ) {
    throw new AppError(403, 'FORBIDDEN', 'Editing node identity requires node rename access');
  }
  if (input.builderSettings !== undefined) {
    const current = await service.get(id);
    if (current.type !== 'builder') {
      throw new AppError(
        400,
        'INVALID_BUILDER_SETTINGS_NODE',
        'Build settings are only supported for Build Worker nodes'
      );
    }
    if (!hasScope(scopes, `nodes:manage:${id}`)) {
      throw new AppError(403, 'FORBIDDEN', 'Editing Build Worker settings requires node manage access');
    }
  }
  if (serviceAddressesUpdateRequested) {
    const current = await service.get(id);
    // The service address is node configuration, not a container setting or the node's identity: every node type
    // that has one (Docker, Nginx, database and storage nodes) needs node manage, and only that.
    if (['docker', 'nginx', 'databases', 'storage'].includes(current.type) && !hasScope(scopes, `nodes:manage:${id}`)) {
      throw new AppError(403, 'FORBIDDEN', 'Editing the node service address requires node manage access');
    }
    if (current.type === 'nginx' && input.confirmDomainDnsUpdate) {
      await assertNodeDomainDnsUpdateAccess(id, scopes);
    }
    if (
      current.type !== 'docker' &&
      current.type !== 'databases' &&
      current.type !== 'storage' &&
      current.type !== 'nginx'
    ) {
      throw new AppError(
        400,
        'INVALID_SERVICE_ADDRESS_NODE',
        'Service address is only supported for Docker, database, and Nginx nodes'
      );
    }
    if (input.secondaryServiceAddress !== undefined && current.type !== 'nginx') {
      throw new AppError(
        400,
        'INVALID_SECONDARY_SERVICE_ADDRESS_NODE',
        'Secondary service address is only supported for Nginx nodes'
      );
    }
  }
  return service.update(id, input, actor.id);
}
