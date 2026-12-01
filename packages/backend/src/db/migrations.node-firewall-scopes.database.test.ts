import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import * as schema from '@/db/schema/index.js';
import { syncPermissionGroupsAtStartup } from '@/lib/startup-scope-sync.js';
import { disposableDatabase, migrateDatabase } from './migration-database.test-helpers.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL): the node firewall gets its own permissions, and everyone who could
 * read or change it through node and hosting permissions keeps that access, with the same node limit.
 */
describe.skipIf(!url)('node firewall scope migration on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let pool: pg.Pool;
  const groups: Record<string, string> = {};
  const node = randomUUID();
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  const scopes = async (name: string) =>
    (await q('select scopes from permission_groups where id = $1', [groups[name]])).rows[0].scopes as string[];

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'node_firewall_scopes');
    pool = database.pool;
    await migrateDatabase(pool, '0287_inference_usage_ledger_retention');
    const insert = async (name: string, value: string[]) => {
      groups[name] = randomUUID();
      await q('insert into permission_groups (id, name, scopes) values ($1, $2, $3)', [
        groups[name],
        `fw-${name}-${groups[name]}`,
        JSON.stringify(value),
      ]);
    };
    await insert('editor', ['nodes:details', 'nodes:manage', 'integrations:hosting:manage']);
    await insert('scoped-editor', [
      `nodes:details:${node}`,
      `nodes:manage:${node}`,
      'integrations:hosting:view',
      `integrations:hosting:manage:${randomUUID()}`,
    ]);
    await insert('node-manager', ['nodes:details', 'nodes:manage', 'integrations:hosting:view']);
    await insert('config-viewer', ['nodes:details', `nodes:config:view:folder/${node}`]);
    await insert('unrelated', ['nodes:details', 'nodes:logs']);
    await insert('already', ['nodes:manage', 'integrations:hosting:manage', 'nodes:firewall:view']);
    await migrateDatabase(pool);
  });

  afterAll(async () => {
    await database?.drop();
  });

  it('keeps editing for holders of node and hosting management, with the same node limit', async () => {
    expect(await scopes('editor')).toEqual(expect.arrayContaining(['nodes:firewall:view', 'nodes:firewall:manage']));
    expect(await scopes('scoped-editor')).toEqual(
      expect.arrayContaining([`nodes:firewall:view:${node}`, `nodes:firewall:manage:${node}`])
    );
    expect(await scopes('scoped-editor')).not.toContain('nodes:firewall:manage');
  });

  it('keeps read access without granting changes that needed hosting management', async () => {
    expect(await scopes('node-manager')).toContain('nodes:firewall:view');
    expect((await scopes('node-manager')).some((scope) => scope.startsWith('nodes:firewall:manage'))).toBe(false);
    expect(await scopes('config-viewer')).toContain(`nodes:firewall:view:folder/${node}`);
  });

  it('leaves other groups and existing grants as they were', async () => {
    expect(await scopes('unrelated')).toEqual(['nodes:details', 'nodes:logs']);
    const already = await scopes('already');
    expect(already.filter((scope) => scope === 'nodes:firewall:view')).toHaveLength(1);
    expect(already).toContain('nodes:firewall:manage');
  });

  it('grants them again after a rollback to a release that dropped them', async () => {
    const db = drizzle(pool, { schema }) as unknown as DrizzleClient;
    await syncPermissionGroupsAtStartup(db, 'standard');
    // A release before 0288 rewrites the built-in groups with its own catalog and drops unknown scopes elsewhere.
    await q(
      `update permission_groups set scopes = (select coalesce(jsonb_agg(scope), '[]'::jsonb)
         from jsonb_array_elements_text(scopes) as entry(scope) where scope not like 'nodes:firewall:%')`
    );

    await syncPermissionGroupsAtStartup(db, 'standard');

    expect(await scopes('editor')).toEqual(expect.arrayContaining(['nodes:firewall:view', 'nodes:firewall:manage']));
    expect(await scopes('scoped-editor')).toEqual(
      expect.arrayContaining([`nodes:firewall:view:${node}`, `nodes:firewall:manage:${node}`])
    );
    expect((await scopes('node-manager')).some((scope) => scope.startsWith('nodes:firewall:manage'))).toBe(false);
    expect(await scopes('config-viewer')).toContain(`nodes:firewall:view:folder/${node}`);
  });
});
