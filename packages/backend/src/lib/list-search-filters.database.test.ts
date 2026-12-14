import 'reflect-metadata';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';
import * as schema from '@/db/schema/index.js';
import { DockerRegistryService } from '@/modules/docker/docker-registry.service.js';
import { DomainListQuerySchema } from '@/modules/domains/domain.schemas.js';
import { DomainsService } from '@/modules/domains/domain.service.js';
import { NodeListQuerySchema } from '@/modules/nodes/nodes.schemas.js';
import { NodesService } from '@/modules/nodes/nodes.service.js';
import { WebhookListQuerySchema } from '@/modules/notifications/notification-webhook.schemas.js';
import { NotificationWebhookService } from '@/modules/notifications/notification-webhook.service.js';
import { ProxyHostListQuerySchema } from '@/modules/proxy/proxy.schemas.js';
import { ProxyService } from '@/modules/proxy/proxy.service.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;
const audit = { log: async () => true } as never;

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL): a search finds `%`, `_` and `\` as written, the node type filter lists
 * exactly that type, and the registry node filter lists only that node's registries.
 */
describe.skipIf(!url)('List search and filters on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let pool: pg.Pool;
  let db: DrizzleClient;
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  const ids: Record<string, string> = {};

  const names = (rows: Array<{ name?: string | null; domain?: string; hostname?: string }>) =>
    rows.map((row) => row.name ?? row.domain ?? row.hostname).sort();

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'list_search_filters');
    pool = database.pool;
    await migrateDatabase(pool);
    db = drizzle(pool, { schema });
    const groupId = (await q(`insert into permission_groups (name) values ('list-filters') returning id`)).rows[0].id;
    const userId = (
      await q(`insert into users (email, name, group_id) values ('lists@example.test', 'Lists', $1) returning id`, [
        groupId,
      ])
    ).rows[0].id;
    for (const name of ['50% off', '500 off', 'a_b', 'axb', 'back\\slash', 'backslash']) {
      await q(`insert into notification_webhooks (name, url) values ($1, 'https://hooks.example.test/x')`, [name]);
    }
    for (const domain of ['a_b.example.test', 'axb.example.test']) {
      await q(`insert into domains (domain, created_by_id) values ($1, $2)`, [domain, userId]);
    }
    const node = async (hostname: string, type: string) =>
      (await q(`insert into nodes (hostname, slug, type) values ($1, $1, $2) returning id`, [hostname, type])).rows[0]
        .id as string;
    ids.storage = await node('store_1', 'storage');
    ids.databases = await node('legacy-db', 'databases');
    ids.docker = await node('storex1', 'docker');
    ids.nginx = await node('edge-1', 'nginx');
    for (const [domain, slug] of [
      ['shop-sse.example.test', 'shop-sse-example-test'],
      ['blog.example.test', 'blog-example-test'],
    ]) {
      await q(`insert into proxy_hosts (node_id, domain_names, slug, created_by_id) values ($1, $2::jsonb, $3, $4)`, [
        ids.nginx,
        JSON.stringify([domain]),
        slug,
        userId,
      ]);
    }
    await q(`insert into docker_registries (name, url, scope) values ('global', 'registry.example.test', 'global')`);
    await q(
      `insert into docker_registries (name, url, scope, node_id) values ('on node', 'node.example.test', 'node', $1)`,
      [ids.docker]
    );
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
  });

  it('finds webhook names with LIKE wildcards in them as written', async () => {
    const service = new NotificationWebhookService(db, audit, {} as never);
    const search = async (text: string) =>
      names((await service.list(WebhookListQuerySchema.parse({ search: text }))).data as Array<{ name: string }>);

    expect(await search('%')).toEqual(['50% off']);
    expect(await search('a_b')).toEqual(['a_b']);
    expect(await search('k\\s')).toEqual(['back\\slash']);
  });

  it('finds domains and node hostnames with LIKE wildcards in them as written', async () => {
    const domains = new DomainsService(db, audit);
    const found = await domains.listDomains(DomainListQuerySchema.parse({ search: 'a_b' }));
    expect(names(found.data as Array<{ domain: string }>)).toEqual(['a_b.example.test']);

    const nodes = new NodesService(db, audit, { getNode: () => undefined } as never, {} as never, {} as never);
    const listed = await nodes.list(NodeListQuerySchema.parse({ search: 'store_' }));
    expect(names(listed.data)).toEqual(['store_1']);
  });

  it('lists nodes of exactly the asked type', async () => {
    const nodes = new NodesService(db, audit, { getNode: () => undefined } as never, {} as never, {} as never);
    const ofType = async (type: string) =>
      (await nodes.list(NodeListQuerySchema.parse({ type }))).data.map((node) => node.id);

    expect(await ofType('databases')).toEqual([ids.databases]);
    expect(await ofType('storage')).toEqual([ids.storage]);
  });

  it('lists only the registries of a node when a node is given', async () => {
    const registries = new DockerRegistryService(db, audit, {} as never, {} as never);

    expect(names(await registries.list(ids.docker))).toEqual(['on node']);
    expect(names(await registries.list())).toEqual(['global', 'on node']);
  });

  it('finds a route by its slug as well as by a domain name', async () => {
    const proxy = new ProxyService(db, {} as never, audit, {} as never, {} as never, {} as never);
    const search = async (text: string) =>
      (await proxy.listProxyHosts(ProxyHostListQuerySchema.parse({ search: text }))).data.map((host) => host.slug);

    expect(await search('shop-sse-example-test')).toEqual(['shop-sse-example-test']);
    expect(await search('shop-sse.example')).toEqual(['shop-sse-example-test']);
    expect(await search('example-test')).toHaveLength(2);
  });
});
