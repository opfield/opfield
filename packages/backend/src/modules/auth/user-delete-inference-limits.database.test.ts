import 'reflect-metadata';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';
import * as schema from '@/db/schema/index.js';
import { syncPermissionGroupsAtStartup } from '@/lib/startup-scope-sync.js';
import { InferenceUsageService } from '@/modules/inference/accounting/inference-usage.service.js';
import { AuthService } from './auth.service.js';
import { AuthSettingsService } from './auth.settings.service.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL): deleting an account removes its inference limit override, deleted
 * accounts are not listed among the usage and limit users, and the update removes the overrides of accounts deleted
 * before.
 */
describe.skipIf(!url)('Inference limits of deleted accounts on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let pool: pg.Pool;
  let db: DrizzleClient;
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);

  const addUser = async (email: string, group = 'viewer') =>
    (
      await q(
        `insert into users (email, name, group_id) select $1, $1, id from permission_groups where name = $2 returning id`,
        [email, group]
      )
    ).rows[0].id as string;
  const addOverride = (userId: string) =>
    q(
      `insert into inference_limit_policies (policy_type, user_id, credits_5h, credits_7d, credits_30d, api_monthly_microdollars)
       values ('user', $1, 1, 2, 3, 4)`,
      [userId]
    );
  const overrides = async () =>
    (await q(`select user_id from inference_limit_policies where policy_type = 'user' order by user_id`)).rows.map(
      (row) => row.user_id as string
    );

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'deleted_user_limits');
    pool = database.pool;
    db = drizzle(pool, { schema });
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
  });

  it('removes on update the overrides of accounts deleted before, keeping those of live accounts', async () => {
    await migrateDatabase(pool, '0293_availability_lease_signer_alerts');
    await syncPermissionGroupsAtStartup(db, 'standard');
    const gone = await addUser('gone@example.test');
    const live = await addUser('live@example.test');
    await addOverride(gone);
    await addOverride(live);
    await q(`update users set deleted_at = now(), is_blocked = true where id = $1`, [gone]);

    await migrateDatabase(pool);

    expect(await overrides()).toEqual([live]);
  }, 120_000);

  it('removes the override with the account and lists only live accounts', async () => {
    await addUser('admin@example.test', 'system-admin');
    const target = await addUser('target@example.test');
    await addOverride(target);
    const sessions = { destroyAllUserSessions: vi.fn(async () => undefined) };
    const auth = new AuthService(db, sessions as never, { incr: async () => 1 } as never, new AuthSettingsService(db), {
      log: vi.fn(async () => true),
    } as never);
    const usage = new InferenceUsageService(
      db,
      { effective: async () => null, usage: async () => null } as never,
      { log: async () => true } as never
    );

    await auth.deleteUser(target, target);

    expect(await overrides()).not.toContain(target);
    expect((await usage.users()).map((user) => user.id)).not.toContain(target);
    expect((await usage.limitUsers()).map((user) => user.id)).not.toContain(target);
    expect((await usage.users()).map((user) => user.email)).toContain('live@example.test');
  });
});
