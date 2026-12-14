import type { OpenAPIHono } from '@hono/zod-openapi';
import { container } from '@/container.js';
import { requireScopeBase } from '@/modules/auth/auth.middleware.js';
import type { AppEnv } from '@/types.js';
import {
  cancelDockerMigrationRoute,
  createDockerMigrationRoute,
  getDockerMigrationRoute,
  listDockerMigrationsRoute,
  preflightDockerMigrationRoute,
  resolveDockerMigrationRoute,
  retryDockerMigrationCleanupRoute,
} from './docker-migration.docs.js';
import {
  DockerMigrationCreateInputSchema,
  DockerMigrationListQuerySchema,
  DockerMigrationPreflightInputSchema,
  DockerMigrationResolveInputSchema,
} from './docker-migration.schemas.js';
import { DockerMigrationService } from './docker-migration.service.js';

export function registerDockerMigrationRoutes(router: OpenAPIHono<AppEnv>) {
  // The service authorizes the source before it claims or probes anything; no migrate grant at all stops here.
  router.openapi(
    { ...preflightDockerMigrationRoute, middleware: requireScopeBase('docker:containers:manage') },
    async (c) => {
      const body = DockerMigrationPreflightInputSchema.parse(await c.req.json());
      const data = await container
        .resolve(DockerMigrationService)
        .preflightMigration(body, c.get('effectiveScopes') ?? []);
      return c.json({ data });
    }
  );

  router.openapi(
    { ...createDockerMigrationRoute, middleware: requireScopeBase('docker:containers:manage') },
    async (c) => {
      const body = DockerMigrationCreateInputSchema.parse(await c.req.json());
      const user = c.get('user')!;
      const data = await container
        .resolve(DockerMigrationService)
        .create(body, user.id, c.get('effectiveScopes') ?? []);
      return c.json({ data }, 202);
    }
  );

  router.openapi(
    { ...listDockerMigrationsRoute, middleware: requireScopeBase('docker:containers:view') },
    async (c) => {
      const query = DockerMigrationListQuerySchema.parse(c.req.query());
      const data = await container.resolve(DockerMigrationService).list(c.get('effectiveScopes') ?? [], query);
      return c.json({ data });
    }
  );

  router.openapi({ ...getDockerMigrationRoute, middleware: requireScopeBase('docker:containers:view') }, async (c) => {
    const data = await container
      .resolve(DockerMigrationService)
      .get(c.req.param('id')!, c.get('effectiveScopes') ?? []);
    return c.json({ data });
  });

  router.openapi(
    { ...cancelDockerMigrationRoute, middleware: requireScopeBase('docker:containers:manage') },
    async (c) => {
      const data = await container
        .resolve(DockerMigrationService)
        .cancel(c.req.param('id')!, c.get('user')!.id, c.get('effectiveScopes') ?? []);
      return c.json({ data });
    }
  );

  router.openapi(
    { ...retryDockerMigrationCleanupRoute, middleware: requireScopeBase('docker:containers:manage') },
    async (c) => {
      const data = await container
        .resolve(DockerMigrationService)
        .retryCleanup(c.req.param('id')!, c.get('user')!.id, c.get('effectiveScopes') ?? []);
      return c.json({ data });
    }
  );

  router.openapi(
    { ...resolveDockerMigrationRoute, middleware: requireScopeBase('docker:containers:manage') },
    async (c) => {
      const body = DockerMigrationResolveInputSchema.parse(await c.req.json());
      const data = await container
        .resolve(DockerMigrationService)
        .resolve(c.req.param('id')!, body, c.get('user')!.id, c.get('effectiveScopes') ?? []);
      return c.json({ data });
    }
  );
}
