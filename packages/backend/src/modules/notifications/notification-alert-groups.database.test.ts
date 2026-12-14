import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';
import * as schema from '@/db/schema/index.js';
import type { OutboundWebhookFetchResponse } from '@/modules/settings/outbound-webhook-request.js';
import { NotificationDispatcherService } from './notification-dispatcher.service.js';
import { buildNotificationTemplateContext, type NotificationEvent } from './notification-templates.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;
const TEMPLATE = '{"m":"{{notification.message}}"}';

function event(type: 'alert.fired' | 'alert.resolved', message: string): NotificationEvent {
  const resource = { type: 'node', id: null, key: 'n1', name: 'node-1' };
  const context = buildNotificationTemplateContext({
    notification: { type, title: 'Node offline', message, timestamp: new Date().toISOString() },
    alert: {
      id: 'rule',
      name: 'Node offline',
      status: type === 'alert.fired' ? 'firing' : 'resolved',
      severity: 'critical',
    },
    resource,
  });
  return { type, title: 'Node offline', message, severity: 'critical', resource, context, timestamp: '' };
}

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL): a webhook with alert grouping sends the alerts of one rule in one
 * state that come close together as one message, waits after the newest of them up to 5 times the wait after the
 * first, cuts messages to the group size, and sends a waiting group at once when Opfield stops.
 */
describe.skipIf(!url)('Alert grouping of a webhook on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let pool: pg.Pool;
  let db: DrizzleClient;
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  let webhookId = '';
  let ruleId = '';
  let otherRuleId = '';
  let sent: string[] = [];
  let answers: number[] = [];

  const dispatcher = () => {
    const service = new NotificationDispatcherService(
      db,
      { decryptSigningSecret: () => null } as never,
      {} as never,
      {} as never
    );
    (service as unknown as { fetchAllowedWebhookTarget: unknown }).fetchAllowedWebhookTarget = async (
      _url: string,
      options: { body?: string }
    ): Promise<OutboundWebhookFetchResponse> => {
      sent.push(String(options.body));
      return { status: answers.shift() ?? 200, text: async () => '', headers: {} };
    };
    return service;
  };

  const grouping = (waitSeconds: number, maxAlerts = 15) =>
    q(
      `update notification_webhooks set group_alerts = true, group_wait_seconds = $2, group_max_alerts = $3 where id = $1`,
      [webhookId, waitSeconds, maxAlerts]
    );

  const alert = async (
    service: NotificationDispatcherService,
    message: string,
    options: { type?: 'alert.fired' | 'alert.resolved'; rule?: string } = {}
  ) => {
    const state = (
      await q(
        `insert into notification_alert_states (rule_id, resource_type, resource_id, status, severity)
         values ($1, 'node', gen_random_uuid()::text, 'firing', 'critical') returning id`,
        [options.rule ?? ruleId]
      )
    ).rows[0].id as string;
    await service.enqueue(
      db,
      [
        {
          id: webhookId,
          url: 'https://hooks.example.test/x',
          method: 'POST',
          bodyTemplate: TEMPLATE,
          headers: {},
          signingSecret: null,
          signingHeader: null,
        },
      ],
      event(options.type ?? 'alert.fired', message),
      state
    );
  };

  /** Make the queued alerts look this many ms old. */
  const age = (ms: number) =>
    q(
      `update notification_delivery_log set created_at = now() - make_interval(secs => $2::float8 / 1000)
       where webhook_id = $1 and status in ('pending', 'retrying')`,
      [webhookId, ms]
    );

  const statuses = async () =>
    (
      await q(`select status, attempt from notification_delivery_log where webhook_id = $1 order by seq`, [webhookId])
    ).rows.map((row) => `${row.status}/${row.attempt}`);

  const timed = async (work: Promise<void>) => {
    const started = Date.now();
    await work;
    return Date.now() - started;
  };

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'notification_alert_groups');
    pool = database.pool;
    await migrateDatabase(pool);
    db = drizzle(pool, { schema });
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    sent = [];
    answers = [];
    webhookId = (
      await q(
        `insert into notification_webhooks (name, url, method, body_template) values ('Receiver', 'https://hooks.example.test/x', 'POST', $1) returning id`,
        [TEMPLATE]
      )
    ).rows[0].id;
    const rule = async (name: string) =>
      (
        await q(
          `insert into notification_alert_rules (name, enabled, type, category, event_pattern, webhook_ids)
           values ($1, true, 'event', 'node', 'node.offline', $2) returning id`,
          [name, JSON.stringify([webhookId])]
        )
      ).rows[0].id as string;
    ruleId = await rule('Node offline');
    otherRuleId = await rule('Node disk full');
  });

  it('is off by default: each alert goes out on its own', async () => {
    const service = dispatcher();
    await alert(service, 'a');
    await alert(service, 'b');
    await service.drainWebhook(webhookId);
    expect(sent).toEqual(['{"m":"a"}', '{"m":"b"}']);
  });

  it('sends the alerts of one rule that came within the wait as one message, as a JSON array', async () => {
    const service = dispatcher();
    await grouping(1);
    for (const name of ['a', 'b', 'c']) await alert(service, name);
    await age(2_000);
    await service.drainWebhook(webhookId);
    expect(sent).toEqual(['[{"m":"a"},{"m":"b"},{"m":"c"}]']);
    expect(await statuses()).toEqual(['success/1', 'success/1', 'success/1']);
  });

  it('sends a group of one alert as without grouping', async () => {
    const service = dispatcher();
    await grouping(1);
    await alert(service, 'only');
    await age(2_000);
    await service.drainWebhook(webhookId);
    expect(sent).toEqual(['{"m":"only"}']);
  });

  it('waits after the newest alert, and an alert that comes meanwhile restarts the wait', async () => {
    const service = dispatcher();
    await grouping(1);
    await alert(service, 'a');
    await age(800);
    const drain = service.drainWebhook(webhookId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await alert(service, 'b');
    const elapsed = await timed(drain);
    expect(sent).toEqual(['[{"m":"a"},{"m":"b"}]']);
    // Without the restart, a would have gone out alone about 200 ms in.
    expect(elapsed).toBeGreaterThanOrEqual(900);
  });

  it('waits at most 5 times the wait after the first alert', async () => {
    const service = dispatcher();
    await grouping(1);
    await alert(service, 'a');
    await age(4_900);
    await alert(service, 'b');
    const elapsed = await timed(service.drainWebhook(webhookId));
    expect(sent).toEqual(['[{"m":"a"},{"m":"b"}]']);
    expect(elapsed).toBeLessThan(800);
  });

  it('cuts a group to the most alerts per message and sends the rest right after', async () => {
    const service = dispatcher();
    await grouping(1, 2);
    for (const name of ['a', 'b', 'c']) await alert(service, name);
    await age(2_000);
    await service.drainWebhook(webhookId);
    expect(sent).toEqual(['[{"m":"a"},{"m":"b"}]', '{"m":"c"}']);
  });

  it('groups by rule and by state, keeping the queue order of the groups', async () => {
    const service = dispatcher();
    await grouping(1);
    await alert(service, 'a');
    await alert(service, 'disk', { rule: otherRuleId });
    await alert(service, 'b');
    await alert(service, 'back', { type: 'alert.resolved' });
    await age(2_000);
    await service.drainWebhook(webhookId);
    expect(sent).toEqual(['[{"m":"a"},{"m":"b"}]', '{"m":"disk"}', '{"m":"back"}']);
  });

  it('keeps a group that could not go out queued together and sends it again without waiting', async () => {
    const service = dispatcher();
    await grouping(1);
    await alert(service, 'a');
    await alert(service, 'b');
    await age(2_000);
    answers = [503];
    await service.drainWebhook(webhookId);
    expect(await statuses()).toEqual(['retrying/1', 'retrying/1']);

    await q(`update notification_webhooks set delivery_paused_until = null where id = $1`, [webhookId]);
    await alert(service, 'c');
    const elapsed = await timed(service.drainWebhook(webhookId));
    expect(sent.slice(1)).toEqual(['[{"m":"a"},{"m":"b"},{"m":"c"}]']);
    expect(elapsed).toBeLessThan(800);
  });

  it('sends a waiting group at once when Opfield stops', async () => {
    const service = dispatcher();
    await grouping(60);
    await alert(service, 'a');
    await alert(service, 'b');
    const drain = service.drainWebhook(webhookId);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sent).toEqual([]);
    service.flushAlertGroups();
    const elapsed = await timed(drain);
    expect(sent).toEqual(['[{"m":"a"},{"m":"b"}]']);
    expect(elapsed).toBeLessThan(2_000);
  });
});
