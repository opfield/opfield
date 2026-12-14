import 'reflect-metadata';
import { OpenAPIHono } from '@hono/zod-openapi';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { errorHandler } from '@/middleware/error-handler.js';
import { type AppMemberKey, AppMembershipService, memberKey } from '@/modules/apps/app-membership.js';
import type { AppEnv } from '@/types.js';
import { DockerAccessResourceService } from './docker-access-resource.service.js';
import { registerDockerBuildRoutes } from './docker-build.routes.js';
import { DockerBuildService } from './docker-build.service.js';

const NODE_A = '11111111-1111-4111-8111-111111111111';
const NODE_B = '22222222-2222-4222-8222-222222222222';

function build(id: string, nodeId: string, containerName: string, minute: number) {
  return {
    id,
    createdAt: new Date(`2026-10-07T10:${String(minute).padStart(2, '0')}:00Z`),
    target: { kind: 'container', nodeId, containerName },
  };
}

const builds = [
  build('33333333-3333-4333-8333-333333333331', NODE_A, 'shop', 3),
  build('33333333-3333-4333-8333-333333333332', NODE_B, 'blog', 2),
  build('33333333-3333-4333-8333-333333333333', NODE_A, 'member', 1),
];

function app() {
  const router = new OpenAPIHono<AppEnv>();
  router.onError(errorHandler);
  router.use('*', async (c, next) => {
    c.set('user', { id: 'user-1', scopes: ['docker:containers:view'] } as never);
    c.set('effectiveScopes', ['docker:containers:view']);
    await next();
  });
  registerDockerBuildRoutes(router);
  return router;
}

function register() {
  container.registerInstance(DockerAccessResourceService, { resolveContainer: vi.fn(async () => null) } as never);
  container.registerInstance(DockerBuildService, { list: vi.fn().mockResolvedValue(builds) } as never);
  // The `member` container on node A belongs to an app.
  const refsForMembers = vi.fn(
    async (keys: readonly AppMemberKey[]) =>
      new Map(
        keys.map((key) => [
          memberKey(key),
          key.type === 'container' && key.id === 'member' ? ({ id: 'app-1' } as never) : null,
        ])
      )
  );
  container.registerInstance(AppMembershipService, { refsForMembers } as never);
}

async function listedIds(query: string) {
  const response = await app().request(`/builds${query}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: Array<{ id: string }> }).data.map((item) => item.id);
}

afterEach(() => container.reset());

describe('GET /builds filters', () => {
  it('keeps only the builds whose target runs on the given node', async () => {
    register();
    expect(await listedIds(`?nodeId=${NODE_B}`)).toEqual([builds[1]!.id]);
    expect(await listedIds(`?nodeId=${NODE_A}`)).toEqual([builds[0]!.id, builds[2]!.id]);
  });

  it('leaves out builds of app members with excludeAppMembers and keeps one app with appId', async () => {
    register();
    expect(await listedIds('')).toEqual(builds.map((item) => item.id));
    expect(await listedIds('?excludeAppMembers=true')).toEqual([builds[0]!.id, builds[1]!.id]);
    expect(await listedIds('?appId=app-1')).toEqual([builds[2]!.id]);
  });
});
