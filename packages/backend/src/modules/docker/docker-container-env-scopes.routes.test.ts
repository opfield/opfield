import 'reflect-metadata';
import { OpenAPIHono } from '@hono/zod-openapi';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container, TOKENS } from '@/container.js';
import { errorHandler } from '@/middleware/error-handler.js';
import { AuditService } from '@/modules/audit/audit.service.js';
import type { AppEnv } from '@/types.js';
import { DockerAvailabilityService } from './availability/docker-availability.service.js';
import { DockerManagementService } from './docker.service.js';
import { registerContainerRoutes } from './docker-container.routes.js';
import { DockerEnvironmentService } from './docker-environment.service.js';
import { DockerSecretService } from './docker-secret.service.js';
import { DockerSnapshotService } from './docker-snapshot.service.js';
import { DockerSourceService } from './docker-source.service.js';

const NODE = '11111111-1111-4111-8111-111111111111';
const CONTAINER = 'a'.repeat(64);

function app(scopes: string[]) {
  const router = new OpenAPIHono<AppEnv>();
  router.onError(errorHandler);
  router.use('*', async (c, next) => {
    c.set('user', { id: 'user-1', scopes } as never);
    c.set('effectiveScopes', scopes);
    await next();
  });
  registerContainerRoutes(router);
  return router;
}

/** A created container "web" with env MODE=a and, optionally, a host bind mount. */
function createdWeb(options: { binds?: string[] } = {}) {
  const docker = {
    inspectContainer: vi.fn(async () => ({
      Id: CONTAINER,
      Name: '/web',
      Config: { Labels: {} },
      HostConfig: { Binds: options.binds ?? [] },
      Mounts: [],
      scopeResourceId: 'web',
    })),
    getContainerEnv: vi.fn(async () => ['MODE=a']),
    getContainerTransition: () => undefined,
    busyWhileTransitioning: (_nodeId: string, _name: string, error: unknown) => error,
    updateContainerEnv: vi.fn(async () => ({ ok: true })),
    updateContainer: vi.fn(async () => ({ ok: true })),
  };
  container.registerInstance(DockerManagementService, docker as never);
  container.registerInstance(DockerSnapshotService, {} as never);
  container.registerInstance(DockerSourceService, { getPendingContainer: vi.fn(async () => null) } as never);
  container.registerInstance(DockerAvailabilityService, {
    resolveRuntimeAccessIdentity: vi.fn(async () => null),
    isContainerManaged: vi.fn(async () => false),
  } as never);
  return docker;
}

/** A Git source container "shop" its first build has not created yet. */
function pendingShop() {
  container.registerInstance(DockerSourceService, {
    getPendingContainer: vi.fn(async (_nodeId: string, name: string) =>
      name === 'shop' ? { containerName: 'shop', scopeResourceId: 'reserved-shop' } : null
    ),
  } as never);
  container.registerInstance(DockerManagementService, {
    inspectContainer: vi.fn().mockRejectedValue(new Error('No such container: shop')),
    getContainerEnv: vi.fn(),
    updateContainerEnv: vi.fn(),
    assertBuildRolloutAllowed: vi.fn().mockResolvedValue(undefined),
  } as never);
  const environment = {
    getDecryptedMap: vi.fn(async () => ({ MODE: 'a' })),
    replace: vi.fn(async () => undefined),
  };
  container.registerInstance(DockerEnvironmentService, environment as never);
  container.registerInstance(DockerSecretService, {
    getSecretKeys: vi.fn().mockResolvedValue(new Set()),
    list: vi.fn().mockResolvedValue([]),
  } as never);
  container.registerInstance(AuditService, { log: vi.fn() } as never);
  container.registerInstance(TOKENS.DrizzleClient, {} as never);
  return environment;
}

const put = (body: unknown) => ({
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

afterEach(() => container.reset());

describe('container environment changes that alter what the container runs', () => {
  const environment = `docker:containers:environment:${NODE}/web`;

  it('refuses a loader variable without the console scope, and allows it with it', async () => {
    const docker = createdWeb();

    const refused = await app([environment]).request(
      `/nodes/${NODE}/containers/${CONTAINER}/env`,
      put({ env: { LD_PRELOAD: '/tmp/x.so' } })
    );
    expect(refused.status).toBe(403);
    expect(docker.updateContainerEnv).not.toHaveBeenCalled();

    const allowed = await app([environment, `docker:containers:console:${NODE}/web`]).request(
      `/nodes/${NODE}/containers/${CONTAINER}/env`,
      put({ env: { LD_PRELOAD: '/tmp/x.so' } })
    );
    expect(allowed.status).toBe(200);
    expect(docker.updateContainerEnv).toHaveBeenCalledOnce();
  });

  it('refuses any env change on a container with a host bind mount without the mounts scope', async () => {
    const docker = createdWeb({ binds: ['/srv/data:/data'] });

    const refused = await app([environment]).request(
      `/nodes/${NODE}/containers/${CONTAINER}/env`,
      put({ env: { MODE: 'b' } })
    );
    expect(refused.status).toBe(403);
    const update = await app([environment, `docker:containers:edit:${NODE}/web`]).request(
      `/nodes/${NODE}/containers/${CONTAINER}/update`,
      { ...put({ env: { MODE: 'b' } }), method: 'POST' }
    );
    expect(update.status).toBe(403);
    expect(docker.updateContainerEnv).not.toHaveBeenCalled();
    expect(docker.updateContainer).not.toHaveBeenCalled();

    const allowed = await app([environment, `docker:containers:mounts:${NODE}/web`]).request(
      `/nodes/${NODE}/containers/${CONTAINER}/env`,
      put({ env: { MODE: 'b' } })
    );
    expect(allowed.status).toBe(200);
  });

  it('refuses a loader variable for a first build without the console scope', async () => {
    const env = pendingShop();

    const refused = await app([`docker:containers:environment:${NODE}/reserved-shop`]).request(
      `/nodes/${NODE}/containers/shop/env`,
      put({ env: { NODE_OPTIONS: '--require /tmp/x.js' } })
    );
    expect(refused.status).toBe(403);
    expect(env.replace).not.toHaveBeenCalled();
  });
});
