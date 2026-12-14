import { hasScope, hasScopeBase, hasScopeForCreation } from '@/lib/permissions.js';
import { dockerScopedNodeIds, hasDockerResourceScope } from './docker-access-resource.service.js';

/**
 * A Docker task has no permission of its own: it is visible to whoever sees the resource it acts on and cancelled by
 * whoever manages that resource. Container tasks (stop, restart, kill, remove, update, recreate, webhook update) act on
 * a container or deployment; an image pull acts on the node's images. Image pulls have no manage scope: cancelling one
 * takes the scope that starts pulls on the node.
 */
export interface DockerTaskRef {
  nodeId: string;
  type: string;
  containerName?: string | null;
}

/** Resolves a container or deployment name on a node to its access resource ID (null when unknown). */
export type DockerTaskResourceResolver = (nodeId: string, name: string) => Promise<string | null>;

const CONTAINER_VIEW = 'docker:containers:view';
const CONTAINER_MANAGE = 'docker:containers:manage';
const IMAGE_VIEW = 'docker:images:view';
const IMAGE_PULL = 'docker:images:pull';

export function isImageTask(task: Pick<DockerTaskRef, 'type'>): boolean {
  return task.type === 'pull';
}

/** The scope that shows a task (for messages); the check itself also takes the resource. */
export function dockerTaskViewScope(task: Pick<DockerTaskRef, 'type'>): string {
  return isImageTask(task) ? IMAGE_VIEW : CONTAINER_VIEW;
}

export function dockerTaskCancelScope(task: Pick<DockerTaskRef, 'type'>): string {
  return isImageTask(task) ? IMAGE_PULL : CONTAINER_MANAGE;
}

/** Whether the scopes can see any task at all (the list and get routes). */
export function hasAnyDockerTaskAccess(scopes: string[]): boolean {
  return hasScopeBase(scopes, CONTAINER_VIEW) || hasScopeBase(scopes, IMAGE_VIEW);
}

/** Whether the scopes can cancel any task at all. */
export function hasAnyDockerTaskCancelAccess(scopes: string[]): boolean {
  return hasScopeBase(scopes, CONTAINER_MANAGE) || hasScopeBase(scopes, IMAGE_PULL);
}

/** The nodes on which the scopes can see some task, or undefined when every node. */
export function dockerTaskNodeIds(scopes: string[]): string[] | undefined {
  if (hasScope(scopes, CONTAINER_VIEW) && hasScope(scopes, IMAGE_VIEW)) return undefined;
  return dockerScopedNodeIds(scopes, [CONTAINER_VIEW, IMAGE_VIEW]);
}

async function checkTask(
  scopes: string[],
  task: DockerTaskRef,
  action: 'view' | 'cancel',
  resolve: DockerTaskResourceResolver
): Promise<boolean> {
  if (isImageTask(task)) {
    return action === 'view'
      ? hasDockerResourceScope(scopes, IMAGE_VIEW, task.nodeId, '')
      : hasScopeForCreation(scopes, IMAGE_PULL, null, task.nodeId);
  }
  const base = action === 'view' ? CONTAINER_VIEW : CONTAINER_MANAGE;
  if (hasDockerResourceScope(scopes, base, task.nodeId, '')) return true;
  if (!task.containerName) return false;
  const resourceId = await resolve(task.nodeId, task.containerName);
  return !!resourceId && hasDockerResourceScope(scopes, base, task.nodeId, resourceId);
}

export function canViewDockerTask(
  scopes: string[],
  task: DockerTaskRef,
  resolve: DockerTaskResourceResolver
): Promise<boolean> {
  return checkTask(scopes, task, 'view', resolve);
}

export function canCancelDockerTask(
  scopes: string[],
  task: DockerTaskRef,
  resolve: DockerTaskResourceResolver
): Promise<boolean> {
  return checkTask(scopes, task, 'cancel', resolve);
}

/** A resolver that asks each container name once. */
export function cachedDockerTaskResolver(resolve: DockerTaskResourceResolver): DockerTaskResourceResolver {
  const cache = new Map<string, Promise<string | null>>();
  return (nodeId, name) => {
    const key = `${nodeId}\u0000${name}`;
    let found = cache.get(key);
    if (!found) {
      found = resolve(nodeId, name);
      cache.set(key, found);
    }
    return found;
  };
}

/** The tasks of `tasks` the scopes can see, in order. */
export async function filterVisibleDockerTasks<T extends DockerTaskRef>(
  scopes: string[],
  tasks: readonly T[],
  resolve: DockerTaskResourceResolver
): Promise<T[]> {
  const cached = cachedDockerTaskResolver(resolve);
  const visible: T[] = [];
  for (const task of tasks) if (await canViewDockerTask(scopes, task, cached)) visible.push(task);
  return visible;
}
