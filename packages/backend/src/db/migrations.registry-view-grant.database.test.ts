import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import * as schema from '@/db/schema/index.js';
import { canonicalizeScopes } from '@/lib/scopes.js';
import { DockerRegistryService } from '@/modules/docker/docker-registry.service.js';
import { disposableDatabase, migrateDatabase, migrationsFolder } from './migration-database.test-helpers.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

const VIEW = 'docker:registries:view';
const ACTION = 'permissions.upgrade_grant';
const NODE_A = randomUUID();
const NODE_B = randomUUID();
const RESOURCE = randomUUID();
const FOLDER = randomUUID();

type Holder = { table: string; column: string; id: string; resourceType: string };

/**
 * A database migrated through 0289, before the grant, with stored grants; `migrateDatabase` then upgrades it.
 * `registries` are the registries saved at upgrade time.
 */
async function upgradedDatabase(suffix: string, registries: Array<{ host: string; nodeId: string | null }>) {
  const database = await disposableDatabase(url!, suffix);
  const pool = database.pool;
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  await migrateDatabase(pool, '0289_user_credentials_valid_after');
  for (const nodeId of [NODE_A, NODE_B]) {
    await q(
      `insert into nodes (id, type, hostname, slug) values ($1, 'docker', gen_random_uuid()::text, gen_random_uuid()::text)`,
      [nodeId]
    );
  }
  const registryIds: Record<string, string> = {};
  for (const registry of registries) {
    registryIds[registry.host] = randomUUID();
    await q(
      `insert into docker_registries (id, name, url, username, encrypted_password, scope, node_id)
       values ($1, $2, $3, 'ci', $4, $5, $6)`,
      [
        registryIds[registry.host],
        registry.host,
        `https://${registry.host}`,
        JSON.stringify({ encryptedKey: 'key', encryptedDek: 'dek' }),
        registry.nodeId ? 'node' : 'global',
        registry.nodeId,
      ]
    );
  }
  const ownerGroup = randomUUID();
  await q('insert into permission_groups (id, name) values ($1, $2)', [ownerGroup, `owner-${ownerGroup}`]);
  const owner = randomUUID();
  await q('insert into users (id, group_id, email, name) values ($1, $2, $3, $4)', [
    owner,
    ownerGroup,
    `${owner}@registry.test`,
    'Owner',
  ]);
  const client = `client-${randomUUID()}`;
  await q('insert into oauth_clients (client_id, client_name, redirect_uris) values ($1, $2, $3)', [
    client,
    'MCP client',
    JSON.stringify(['https://client.example.com/callback']),
  ]);

  const holders: Record<string, Holder> = {};
  const insert = {
    group: async (name: string, scopes: string[], builtin = false) => {
      const id = randomUUID();
      await q('insert into permission_groups (id, name, scopes, is_builtin) values ($1, $2, $3, $4)', [
        id,
        `${name}-${id}`,
        JSON.stringify(scopes),
        builtin,
      ]);
      holders[name] = { table: 'permission_groups', column: 'scopes', id, resourceType: 'permission_group' };
    },
    user: async (name: string, scopes: string[]) => {
      const id = randomUUID();
      await q('insert into users (id, group_id, email, name, additional_scopes) values ($1, $2, $3, $4, $5)', [
        id,
        ownerGroup,
        `${id}@registry.test`,
        name,
        JSON.stringify(scopes),
      ]);
      holders[name] = { table: 'users', column: 'additional_scopes', id, resourceType: 'user' };
    },
    token: async (name: string, scopes: string[], expiresAt: Date | null = null) => {
      const id = randomUUID();
      await q(
        `insert into api_tokens (id, user_id, name, token_hash, token_prefix, scopes, expires_at)
         values ($1, $2, $3, gen_random_uuid()::text, 'opf_test', $4, $5)`,
        [id, owner, name, JSON.stringify(scopes), expiresAt]
      );
      holders[name] = { table: 'api_tokens', column: 'scopes', id, resourceType: 'api_token' };
    },
    refreshToken: async (name: string, scopes: string[]) => {
      const id = randomUUID();
      await q(
        `insert into oauth_refresh_tokens (id, token_hash, token_prefix, client_id, user_id, scopes, expires_at)
         values ($1, gen_random_uuid()::text, 'opr_test', $2, $3, $4, now() + interval '30 days')`,
        [id, client, owner, JSON.stringify(scopes)]
      );
      holders[name] = { table: 'oauth_refresh_tokens', column: 'scopes', id, resourceType: 'oauth_refresh_token' };
    },
    accessToken: async (name: string, scopes: string[], revoked = false) => {
      const id = randomUUID();
      await q(
        `insert into oauth_access_tokens (id, token_hash, token_prefix, client_id, user_id, scopes, expires_at, revoked_at)
         values ($1, gen_random_uuid()::text, 'opa_test', $2, $3, $4, now() + interval '1 hour', $5)`,
        [id, client, owner, JSON.stringify(scopes), revoked ? new Date() : null]
      );
      holders[name] = { table: 'oauth_access_tokens', column: 'scopes', id, resourceType: 'oauth_access_token' };
    },
  };

  const scopes = async (name: string) => {
    const holder = holders[name];
    return (await q(`select ${holder.column} as scopes from ${holder.table} where id = $1`, [holder.id])).rows[0]
      .scopes as string[];
  };
  const audit = async () =>
    (
      await q(
        `select user_id, resource_type, resource_id, details from audit_log where action = $1 order by resource_id`,
        [ACTION]
      )
    ).rows as Array<{ user_id: string | null; resource_type: string; resource_id: string; details: any }>;
  const snapshot = async () =>
    Object.fromEntries(await Promise.all(Object.keys(holders).map(async (name) => [name, await scopes(name)])));
  const service = () => {
    const db = drizzle(pool, { schema }) as unknown as DrizzleClient;
    const crypto = { decryptString: () => 'registry-password' };
    return new DockerRegistryService(db, {} as never, crypto as never, {} as never);
  };

  return { database, pool, q, insert, holders, scopes, audit, snapshot, service, registryIds };
}

/** Runs the statements of migration 0290 again, as a second start (or a repeated upgrade) would. */
async function rerunGrant(pool: pg.Pool) {
  const sql = readFileSync(`${migrationsFolder}/0290_registry_view_for_pulls.sql`, 'utf8');
  for (const statement of sql.split('--> statement-breakpoint')) {
    if (statement.trim()) await pool.query(statement);
  }
}

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL): pulling with saved registry credentials needs docker:registries:view,
 * and every stored grant that pulled with them before the upgrade keeps doing so.
 */
describe.skipIf(!url)('registry view grant on upgrade, with registries of one node only', () => {
  let setup: Awaited<ReturnType<typeof upgradedDatabase>>;

  beforeAll(async () => {
    setup = await upgradedDatabase('registry_view_node', [{ host: 'registry.b.test', nodeId: NODE_B }]);
    const { insert } = setup;
    await insert.group('broad-create', ['docker:containers:view', 'docker:containers:create']);
    await insert.group('node-b-edit', [
      `docker:containers:view:${NODE_B}`,
      `docker:containers:edit:${NODE_B}/${RESOURCE}`,
    ]);
    await insert.group('node-a-create', [
      `docker:containers:create:${NODE_A}`,
      `docker:containers:manage:node/${NODE_A}`,
    ]);
    await insert.group('folder-pull', [`docker:images:pull:folder/${FOLDER}`]);
    await insert.group('unrelated', ['docker:containers:view', 'docker:registries:create', 'docker:compose:manage']);
    await insert.group('already', ['docker:containers:create', 'docker:registries:edit']);
    await insert.group('built-in', ['docker:containers:create'], true);
    await insert.user('user-node-a', [`docker:images:pull:${NODE_A}`]);
    await insert.user('user-node-b', [`docker:containers:manage:${NODE_B}`]);
    await insert.token('token-node-b', [`docker:containers:manage:node/${NODE_B}`]);
    await insert.token('token-expired', ['docker:containers:create'], new Date(Date.now() - 60_000));
    await insert.token('token-viewer', ['docker:containers:view']);
    await insert.refreshToken('grant-webhooks', [`docker:containers:webhooks:${NODE_B}/${RESOURCE}`]);
    await insert.accessToken('grant-access', ['docker:containers:create']);
    await insert.accessToken('grant-revoked', ['docker:containers:create'], true);
    await migrateDatabase(setup.pool);
  }, 300_000);

  afterAll(async () => {
    await setup?.database.drop();
  });

  it('grants the view to custom groups, users, tokens and grants that could pull with a saved registry', async () => {
    const { scopes } = setup;
    expect(await scopes('broad-create')).toEqual(['docker:containers:view', 'docker:containers:create', VIEW]);
    expect(await scopes('node-b-edit')).toContain(VIEW);
    expect(await scopes('folder-pull')).toEqual([`docker:images:pull:folder/${FOLDER}`, VIEW]);
    expect(await scopes('user-node-b')).toEqual([`docker:containers:manage:${NODE_B}`, VIEW]);
    expect(await scopes('token-node-b')).toEqual([`docker:containers:manage:node/${NODE_B}`, VIEW]);
    expect(await scopes('grant-webhooks')).toEqual([`docker:containers:webhooks:${NODE_B}/${RESOURCE}`, VIEW]);
    expect(await scopes('grant-access')).toEqual(['docker:containers:create', VIEW]);
    // The release's own normalization keeps it.
    expect(canonicalizeScopes(await scopes('broad-create'))).toContain(VIEW);
  });

  it('grants nothing where no saved registry was usable, or nothing could pull', async () => {
    const { scopes } = setup;
    expect(await scopes('node-a-create')).toEqual([
      `docker:containers:create:${NODE_A}`,
      `docker:containers:manage:node/${NODE_A}`,
    ]);
    expect(await scopes('user-node-a')).toEqual([`docker:images:pull:${NODE_A}`]);
    expect(await scopes('unrelated')).toEqual([
      'docker:containers:view',
      'docker:registries:create',
      'docker:compose:manage',
    ]);
    expect(await scopes('already')).toEqual(['docker:containers:create', 'docker:registries:edit']);
    expect(await scopes('built-in')).toEqual(['docker:containers:create']);
    expect(await scopes('token-expired')).toEqual(['docker:containers:create']);
    expect(await scopes('token-viewer')).toEqual(['docker:containers:view']);
    expect(await scopes('grant-revoked')).toEqual(['docker:containers:create']);
  });

  it('records every changed grant in the audit log as a system action', async () => {
    const { holders, audit } = setup;
    const granted = [
      'broad-create',
      'node-b-edit',
      'folder-pull',
      'user-node-b',
      'token-node-b',
      'grant-webhooks',
      'grant-access',
    ];
    const rows = await audit();
    expect(rows.map((row) => row.resource_id).sort()).toEqual(granted.map((name) => holders[name].id).sort());
    for (const name of granted) {
      const row = rows.find((entry) => entry.resource_id === holders[name].id)!;
      expect(row.user_id).toBeNull();
      expect(row.resource_type).toBe(holders[name].resourceType);
      expect(row.details.addedScopes).toEqual([VIEW]);
      expect(row.details.grantedFor.length).toBeGreaterThan(0);
      expect(typeof row.details.reason).toBe('string');
    }
    const broad = rows.find((entry) => entry.resource_id === holders['broad-create'].id)!;
    expect(broad.details.grantedFor).toEqual(['docker:containers:create']);
    expect(broad.details.name).toMatch(/^broad-create-/);
  });

  it('changes nothing when it runs again', async () => {
    const { pool, snapshot, audit } = setup;
    const before = await snapshot();
    const auditBefore = await audit();
    await rerunGrant(pool);
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual(auditBefore);
  });

  it('lets a node-limited grant pull with its node registry again', async () => {
    const { scopes, service, registryIds } = setup;
    const registries = service();
    const registryId = registryIds['registry.b.test'];
    const image = 'registry.b.test/team/app:1';
    const before = [`docker:containers:view:${NODE_B}`, `docker:containers:edit:${NODE_B}/${RESOURCE}`];
    // What 2.13.10 gave this caller: the node's registry.
    await expect(registries.resolveAuthCandidatesForImagePull(NODE_B, image)).resolves.toEqual([
      expect.objectContaining({ registryId }),
    ]);
    // Without the grant the check leaves it out; with the stored grant the pull uses it again.
    await expect(
      registries.resolveAuthCandidatesForImagePull(NODE_B, image, undefined, { actorScopes: before })
    ).resolves.toEqual([]);
    const after = await scopes('node-b-edit');
    await expect(
      registries.resolveAuthCandidatesForImagePull(NODE_B, image, undefined, { actorScopes: after })
    ).resolves.toEqual([expect.objectContaining({ registryId })]);
    await expect(registries.getAuthForPull(registryId, NODE_B, { actorScopes: after })).resolves.toMatchObject({
      registryId,
    });
  });
});

describe.skipIf(!url)('registry view grant on upgrade, with a global registry', () => {
  let setup: Awaited<ReturnType<typeof upgradedDatabase>>;

  beforeAll(async () => {
    setup = await upgradedDatabase('registry_view_global', [{ host: 'registry.global.test', nodeId: null }]);
    const { insert } = setup;
    await insert.group('node-a-create', [`docker:containers:create:${NODE_A}`]);
    await insert.token('token-node-a-pull', [`docker:images:pull:node/${NODE_A}`]);
    await insert.group('unrelated', ['docker:containers:view', 'docker:images:view']);
    await migrateDatabase(setup.pool);
  }, 300_000);

  afterAll(async () => {
    await setup?.database.drop();
  });

  it('grants the view to node-limited grants, which could use the global registry on their node', async () => {
    const { scopes, audit, holders } = setup;
    expect(await scopes('node-a-create')).toEqual([`docker:containers:create:${NODE_A}`, VIEW]);
    expect(await scopes('token-node-a-pull')).toEqual([`docker:images:pull:node/${NODE_A}`, VIEW]);
    expect(await scopes('unrelated')).toEqual(['docker:containers:view', 'docker:images:view']);
    expect((await audit()).map((row) => row.resource_id).sort()).toEqual(
      [holders['node-a-create'].id, holders['token-node-a-pull'].id].sort()
    );
  });

  it('lets the pull a created container made before the upgrade use the global registry again', async () => {
    const { scopes, service, registryIds } = setup;
    const registries = service();
    const registryId = registryIds['registry.global.test'];
    const image = 'registry.global.test/team/app:1';
    await expect(
      registries.resolveAuthCandidatesForImagePull(NODE_A, image, registryId, {
        actorScopes: [`docker:containers:create:${NODE_A}`],
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'REGISTRY_USE_FORBIDDEN' });
    const after = await scopes('node-a-create');
    await expect(
      registries.resolveAuthCandidatesForImagePull(NODE_A, image, registryId, { actorScopes: after })
    ).resolves.toEqual([expect.objectContaining({ registryId })]);
    await expect(
      registries.resolveAuthCandidatesForImagePull(NODE_A, image, undefined, { actorScopes: after })
    ).resolves.toEqual([expect.objectContaining({ registryId })]);
  });
});
