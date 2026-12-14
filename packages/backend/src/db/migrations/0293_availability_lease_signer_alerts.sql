-- Built-in alert rules on the availability lease signing key (category opfield): "Availability lease signing key out
-- of verification" (event lease_signer.out_of_verification: the manifests are signed with a policy key no longer handed
-- to nodes and relays as trusted, for 2 minutes) and "Availability lease members do not trust the signing key" (event
-- lease_signer.untrusted: daemons or relays that report do not list the key, for 30 minutes, longer than a key
-- rotation's overlap). Both resolve by themselves once the state is clean. They notify the enabled webhooks the enabled
-- node and Opfield rules notify now. Created once each: an install that already has such a rule keeps its own. Like a
-- rule created in the UI they go to the end of the ungrouped rules, in the order written here: the second is stamped a
-- microsecond after the first, so both also sort after any rule created earlier in the same migration run.
INSERT INTO "notification_alert_rules" (
  "name", "enabled", "type", "severity", "category", "event_pattern", "duration_seconds", "fire_threshold_percent",
  "resolve_after_seconds", "resolve_threshold_percent", "resource_ids", "message_template", "webhook_ids",
  "cooldown_seconds", "is_builtin", "sort_order", "created_at", "updated_at"
)
SELECT
  'Availability lease signing key out of verification', true, 'event', 'critical', 'opfield',
  'lease_signer.out_of_verification', 120, 100, 60, 100,
  '[]'::jsonb,
  'Availability lease manifests are signed with policy key {{details.signing_key_id}} ({{details.key_status}}), which nodes and relays added since cannot verify, so they take no part in failover. Opfield moves the signing to the active relay policy key by itself; if this alert stays, check the relay policy keys.',
  coalesce(
    (
      SELECT jsonb_agg(DISTINCT "w"."id"::text)
      FROM "notification_alert_rules" AS "r"
      CROSS JOIN LATERAL jsonb_array_elements_text("r"."webhook_ids") AS "rw"("id")
      JOIN "notification_webhooks" AS "w" ON "w"."id"::text = "rw"."id" AND "w"."enabled"
      WHERE "r"."enabled" AND "r"."category" IN ('node', 'opfield')
    ),
    '[]'::jsonb
  ),
  3600, true,
  (SELECT coalesce(max("sort_order") + 1, 0) FROM "notification_alert_rules" WHERE "folder_id" IS NULL),
  clock_timestamp(), clock_timestamp()
WHERE NOT EXISTS (
  SELECT 1 FROM "notification_alert_rules"
  WHERE "category" = 'opfield' AND "event_pattern" = 'lease_signer.out_of_verification'
);
--> statement-breakpoint
INSERT INTO "notification_alert_rules" (
  "name", "enabled", "type", "severity", "category", "event_pattern", "duration_seconds", "fire_threshold_percent",
  "resolve_after_seconds", "resolve_threshold_percent", "resource_ids", "message_template", "webhook_ids",
  "cooldown_seconds", "is_builtin", "sort_order", "created_at", "updated_at"
)
SELECT
  'Availability lease members do not trust the signing key', true, 'event', 'critical', 'opfield',
  'lease_signer.untrusted', 1800, 100, 60, 100,
  '[]'::jsonb,
  '{{details.untrusting_members}} daemons and relays that report to Opfield do not trust availability lease signing key {{details.signing_key_id}} ({{details.member_ids}}): they cannot verify the lease manifests and take no part in failover. Check that they are connected to Opfield and up to date.',
  coalesce(
    (
      SELECT jsonb_agg(DISTINCT "w"."id"::text)
      FROM "notification_alert_rules" AS "r"
      CROSS JOIN LATERAL jsonb_array_elements_text("r"."webhook_ids") AS "rw"("id")
      JOIN "notification_webhooks" AS "w" ON "w"."id"::text = "rw"."id" AND "w"."enabled"
      WHERE "r"."enabled" AND "r"."category" IN ('node', 'opfield')
    ),
    '[]'::jsonb
  ),
  3600, true,
  (SELECT coalesce(max("sort_order") + 1, 0) FROM "notification_alert_rules" WHERE "folder_id" IS NULL),
  clock_timestamp() + interval '1 microsecond', clock_timestamp() + interval '1 microsecond'
WHERE NOT EXISTS (
  SELECT 1 FROM "notification_alert_rules" WHERE "category" = 'opfield' AND "event_pattern" = 'lease_signer.untrusted'
);
