import { hasScope } from '@/lib/permissions.js';
import { AppError } from '@/middleware/error-handler.js';
import type { HostingAction, HostingSettings } from './hosting-provider.types.js';

export function assertHostingScope(scopes: string[], scope: string, id?: string): void {
  const requiredScope = id ? `${scope}:${id}` : scope;
  if (!hasScope(scopes, requiredScope)) {
    throw new AppError(403, 'HOSTING_ACCESS_DENIED', 'You do not have access to this hosting operation', {
      requiredScope,
    });
  }
}

export function canViewHostingFinance(scopes: string[], connectorId: string): boolean {
  return hasScope(scopes, `hosting:billing:view:${connectorId}`);
}

/** Deleting a VM has its own scope; power, resize and recovery are VM management. */
export function hostingActionScope(action: HostingAction): string {
  return action === 'delete' ? 'hosting:resources:delete' : 'hosting:resources:manage';
}

/** Check every hosted role before returning any affected node names or dispatching the action. */
export function assertHostingResourceAction(
  scopes: string[],
  resourceId: string,
  action: HostingAction,
  nodeIds: string[]
): void {
  assertHostingScope(scopes, hostingActionScope(action), resourceId);
  for (const nodeId of nodeIds) {
    assertHostingScope(scopes, 'nodes:details', nodeId);
    assertHostingScope(scopes, action === 'delete' ? 'nodes:delete' : 'nodes:manage', nodeId);
  }
}

export function assertHostingAdoptionAuthority(scopes: string[], settings: HostingSettings): void {
  if (!settings.adoptionEnabled) return;
  if (settings.adoptionNodeIds.length === 0) {
    assertHostingScope(scopes, 'nodes:manage');
    assertHostingScope(scopes, 'nodes:details');
  } else {
    for (const nodeId of settings.adoptionNodeIds) {
      assertHostingScope(scopes, 'nodes:manage', nodeId);
      assertHostingScope(scopes, 'nodes:details', nodeId);
    }
  }
}
