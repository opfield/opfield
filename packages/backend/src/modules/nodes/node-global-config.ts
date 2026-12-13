import { hasScope } from '@/lib/permissions.js';
import { ConfigValidatorService } from '@/services/config-validator.service.js';
import type { NodeDispatchService } from '@/services/node-dispatch.service.js';

const validator = new ConfigValidatorService();

/**
 * Why nginx.conf content may not be written by this caller; empty when it may. nginx.conf is loaded by a root nginx
 * master, so without proxy:unrestricted it gets the directives of Opfield's own nginx.conf only (plus the statements
 * the node's current nginx.conf already has). Whether the node allows host file writes at all is checked when the
 * command is sent (NodeDispatchService.updateGlobalConfig).
 */
export async function globalConfigWriteErrors(
  dispatch: Pick<NodeDispatchService, 'readGlobalConfig'>,
  nodeId: string,
  content: string,
  scopes: readonly string[]
): Promise<string[]> {
  if (hasScope(scopes, 'proxy:unrestricted')) return [];
  const current = await dispatch.readGlobalConfig(nodeId);
  if (!current.success) return [current.error || 'Could not read the current nginx config of the node'];
  const result = validator.validateGlobalConfig(content, current.detail ?? '');
  return result.valid ? [] : [`nginx.conf needs proxy:unrestricted: ${result.errors.join('; ')}`];
}
