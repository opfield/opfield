import type { OpenAPIHono } from '@hono/zod-openapi';
import { container } from '@/container.js';
import { AppError } from '@/middleware/error-handler.js';
import type { AppEnv } from '@/types.js';
import { forceCancelTaskRoute, getTaskRoute, listTasksRoute } from './docker.docs.js';
import { DockerAccessResourceService } from './docker-access-resource.service.js';
import { DockerTaskService } from './docker-task.service.js';
import {
  canCancelDockerTask,
  canViewDockerTask,
  dockerTaskCancelScope,
  dockerTaskNodeIds,
  dockerTaskViewScope,
  filterVisibleDockerTasks,
  hasAnyDockerTaskAccess,
  hasAnyDockerTaskCancelAccess,
} from './docker-task-access.js';

function resolveTaskResource() {
  const resources = container.resolve(DockerAccessResourceService);
  return (nodeId: string, name: string) => resources.resolveResourceByName(nodeId, name);
}

function requireAnyTaskAccess(scopes: string[], cancel = false): void {
  if (cancel ? hasAnyDockerTaskCancelAccess(scopes) : hasAnyDockerTaskAccess(scopes)) return;
  throw new AppError(
    403,
    'FORBIDDEN',
    cancel
      ? 'Missing required scope: docker:containers:manage or docker:images:pull'
      : 'Missing required scope: docker:containers:view or docker:images:view'
  );
}

export function registerTaskRoutes(router: OpenAPIHono<AppEnv>) {
  // ─── Task routes ──────────────────────────────────────────────────────
  // A task is visible to whoever sees the resource it acts on and cancelled by whoever manages it (docker-task-access.ts).

  // List tasks
  router.openapi(listTasksRoute, async (c) => {
    const scopes = c.get('effectiveScopes') || [];
    requireAnyTaskAccess(scopes);
    const service = container.resolve(DockerTaskService);
    const nodeId = c.req.query('nodeId');
    const status = c.req.query('status');
    const type = c.req.query('type');
    // Validated by the route's query schema (an integer from 1 to 1000).
    const limitParam = c.req.query('limit');
    const limit = limitParam ? Number(limitParam) : undefined;
    const allowedNodeIds = dockerTaskNodeIds(scopes);
    const rows = await service.list({
      nodeId,
      status,
      type,
      limit: allowedNodeIds ? undefined : limit,
      allowedNodeIds,
    });
    if (!allowedNodeIds) return c.json({ data: rows });
    const visible = await filterVisibleDockerTasks(scopes, rows, resolveTaskResource());
    return c.json({ data: limit ? visible.slice(0, limit) : visible });
  });

  // Get single task
  router.openapi(getTaskRoute, async (c) => {
    const scopes = c.get('effectiveScopes') || [];
    requireAnyTaskAccess(scopes);
    const service = container.resolve(DockerTaskService);
    const data = await service.get(c.req.param('id')!);
    if (!(await canViewDockerTask(scopes, data, resolveTaskResource()))) {
      throw new AppError(403, 'FORBIDDEN', `Missing required scope: ${dockerTaskViewScope(data)} for this task`);
    }
    return c.json({ data });
  });

  router.openapi(forceCancelTaskRoute, async (c) => {
    const scopes = c.get('effectiveScopes') || [];
    requireAnyTaskAccess(scopes, true);
    const service = container.resolve(DockerTaskService);
    const id = c.req.param('id')!;
    const task = await service.get(id);
    if (!(await canCancelDockerTask(scopes, task, resolveTaskResource()))) {
      throw new AppError(403, 'FORBIDDEN', `Missing required scope: ${dockerTaskCancelScope(task)} for this task`);
    }
    const data = await service.forceCancel(id);
    return c.json({ data });
  });
}
