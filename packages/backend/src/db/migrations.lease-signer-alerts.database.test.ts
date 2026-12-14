import { describe, expect, it } from 'vitest';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

const seededRules = `select name, enabled, type, severity, event_pattern, duration_seconds, resolve_after_seconds, resource_ids,
  webhook_ids, is_builtin from notification_alert_rules
  where category = 'opfield' and event_pattern in ('lease_signer.out_of_verification', 'lease_signer.untrusted')
  order by event_pattern`;

/** Migration 0293: alerts on the availability lease signing key, through the webhooks the install already alerts on. */
describe.skipIf(!url)('Built-in availability lease signing alert rules on disposable PostgreSQL', () => {
  it('are seeded on upgrade with the webhooks of the enabled node and Opfield rules', async () => {
    const fresh = await disposableDatabase(url!, 'lease_signer_rules_upgrade');
    try {
      await migrateDatabase(fresh.pool, '0292_sandbox_job_output');
      const webhook = async (name: string) =>
        (
          await fresh.pool.query(
            `insert into notification_webhooks (name, url, enabled) values ($1, $2, true) returning id`,
            [name, `https://hooks.example.test/${name}`]
          )
        ).rows[0].id as string;
      const [nodeHook, proxyHook] = [await webhook('node'), await webhook('proxy')];
      await fresh.pool.query(
        `insert into notification_alert_rules (name, enabled, type, category, event_pattern, webhook_ids)
         values ('Node down', true, 'event', 'node', 'offline', $1), ('Proxy down', true, 'event', 'proxy', 'health.offline', $2)`,
        [JSON.stringify([nodeHook]), JSON.stringify([proxyHook])]
      );

      await migrateDatabase(fresh.pool);

      const rows = (await fresh.pool.query(seededRules)).rows;
      expect(rows).toEqual([
        expect.objectContaining({
          name: 'Availability lease signing key out of verification',
          enabled: true,
          type: 'event',
          severity: 'critical',
          event_pattern: 'lease_signer.out_of_verification',
          duration_seconds: 120,
          resolve_after_seconds: 60,
          resource_ids: [],
          webhook_ids: [nodeHook],
          is_builtin: true,
        }),
        expect.objectContaining({
          name: 'Availability lease members do not trust the signing key',
          event_pattern: 'lease_signer.untrusted',
          duration_seconds: 1800,
          webhook_ids: [nodeHook],
          is_builtin: true,
        }),
      ]);
      const order = (
        await fresh.pool.query(
          `select name from notification_alert_rules where folder_id is null order by sort_order, created_at`
        )
      ).rows.map((row) => row.name as string);
      expect(order.slice(-2)).toEqual([
        'Availability lease signing key out of verification',
        'Availability lease members do not trust the signing key',
      ]);
    } finally {
      await fresh.drop();
    }
  }, 60_000);

  it('keeps a rule the install already has', async () => {
    const existing = await disposableDatabase(url!, 'lease_signer_rules_existing');
    try {
      await migrateDatabase(existing.pool, '0292_sandbox_job_output');
      await existing.pool.query(
        `insert into notification_alert_rules (name, enabled, type, severity, category, event_pattern)
         values ('My lease alert', false, 'event', 'warning', 'opfield', 'lease_signer.untrusted')`
      );
      await migrateDatabase(existing.pool);
      const rows = (await existing.pool.query(seededRules)).rows;
      expect(rows.map((row) => [row.event_pattern, row.name, row.is_builtin])).toEqual([
        ['lease_signer.out_of_verification', 'Availability lease signing key out of verification', true],
        ['lease_signer.untrusted', 'My lease alert', false],
      ]);
    } finally {
      await existing.drop();
    }
  }, 60_000);
});
