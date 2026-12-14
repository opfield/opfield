-- v2.14 scope catalog merge. 71 names merge into the scopes that now cover them (`old:<suffix>` -> `new:<suffix>`,
-- resource, folder, node and Git qualifiers preserved): folder management into each section's edit scope, deletes into
-- edit, GitLab and GitHub into one set of Git scopes (the connector tells the provider), and five new scopes
-- (hosting:resources:manage, hosting:snapshots:manage, housekeeping:manage, logs:tokens:manage,
-- status-page:incidents:manage). nodes:backups:execute, docker:tasks and docker:tasks:manage are dropped: the backup
-- runner and Docker tasks are checked through the resources they act on. Nothing else is added.
-- Grants keep the merged names next to their replacements (keep_retired): an updater of a v2.13 release rolls back
-- without restoring the database, and that release drops every name it does not know, so it must still find its own.
-- Merged names grant nothing in v2.14, and its startup converts grants again when such a release wrote them.
-- OAuth/MCP credentials (delegated) do not gain a target the client must get explicit consent for when the merged
-- name did not need it (OAUTH_CONSENT_GATED_MERGES; the Git manage names only without a qualifier,
-- OAUTH_CONSENT_GATED_BARE_MERGES): the name stays and grants nothing, and the client asks again.
-- Required-scope lists of pending work are replaced. The mapping mirrors MIGRATION_0294_MERGED_SCOPES in
-- packages/backend/src/lib/scopes-aliases.ts. Re-running is a no-op.
CREATE OR REPLACE FUNCTION opfield_scope_catalog_merge_0294(scopes jsonb, keep_retired boolean, delegated boolean)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  WITH retired(old_scope, new_scope) AS (
    VALUES
      ('storage:credentials:use', 'storage:objects:write'::text),
      ('nodes:backups:execute', NULL),
      ('storage:folders:manage', 'storage:edit'),
      ('pki:ca:folders:manage', 'pki:ca:edit'),
      ('pki:templates:folders:manage', 'pki:templates:edit'),
      ('domains:folders:manage', 'domains:edit'),
      ('proxy:folders:manage', 'proxy:edit'),
      ('proxy:templates:folders:manage', 'proxy:templates:manage'),
      ('pages:folders:manage', 'pages:edit'),
      ('ssl:cert:folders:manage', 'ssl:cert:issue'),
      ('acl:folders:manage', 'acl:edit'),
      ('nodes:folders:manage', 'nodes:manage'),
      ('apps:folders:manage', 'apps:edit'),
      ('admin:users:folders:manage', 'admin:users'),
      ('admin:groups:folders:manage', 'admin:groups'),
      ('databases:folders:manage', 'databases:edit'),
      ('notifications:alerts:folders:manage', 'notifications:alerts:manage'),
      ('notifications:webhooks:folders:manage', 'notifications:webhooks:manage'),
      ('logs:environments:folders:manage', 'logs:environments:edit'),
      ('logs:schemas:folders:manage', 'logs:schemas:edit'),
      ('pki:templates:delete', 'pki:templates:edit'),
      ('domains:delete', 'domains:edit'),
      ('acl:delete', 'acl:edit'),
      ('docker:networks:delete', 'docker:networks:edit'),
      ('docker:registries:delete', 'docker:registries:edit'),
      ('logs:environments:delete', 'logs:environments:edit'),
      ('logs:schemas:delete', 'logs:schemas:edit'),
      ('pki:cert:deploy', 'pki:cert:view'),
      ('proxy:raw:write', 'proxy:advanced'),
      ('pages:deployments:manage', 'pages:deploy'),
      ('pages:tags:manage', 'pages:deploy'),
      ('pages:tokens:manage', 'pages:edit'),
      ('nodes:rename', 'nodes:manage'),
      ('nodes:lock', 'nodes:manage'),
      ('nodes:firewall:view', 'nodes:details'),
      ('nodes:firewall:manage', 'nodes:manage'),
      ('integrations:cloudflare:sync', 'integrations:cloudflare:view'),
      ('hosting:resources:power', 'hosting:resources:manage'),
      ('hosting:resources:resize', 'hosting:resources:manage'),
      ('hosting:resources:recover', 'hosting:resources:manage'),
      ('hosting:snapshots:create', 'hosting:snapshots:manage'),
      ('hosting:snapshots:delete', 'hosting:snapshots:manage'),
      ('hosting:snapshots:folders:manage', 'hosting:snapshots:manage'),
      ('housekeeping:run', 'housekeeping:manage'),
      ('housekeeping:configure', 'housekeeping:manage'),
      ('ai:skills:manage', 'feat:ai:configure'),
      ('ai:sandbox:tier:medium', 'ai:sandbox:use'),
      ('ai:sandbox:manage', 'feat:ai:configure'),
      ('inference:models:manage', 'inference:providers:manage'),
      ('docker:containers:export', 'docker:containers:files:read'),
      ('docker:containers:migrate', 'docker:containers:manage'),
      ('docker:volumes:export', 'docker:volumes:files:read'),
      ('docker:tasks', NULL),
      ('docker:tasks:manage', NULL),
      ('logs:tokens:view', 'logs:environments:view'),
      ('logs:tokens:create', 'logs:tokens:manage'),
      ('logs:tokens:delete', 'logs:tokens:manage'),
      ('status-page:incidents:create', 'status-page:incidents:manage'),
      ('status-page:incidents:update', 'status-page:incidents:manage'),
      ('status-page:incidents:resolve', 'status-page:incidents:manage'),
      ('status-page:incidents:delete', 'status-page:incidents:manage'),
      ('integrations:gitlab:view', 'integrations:git:view'),
      ('integrations:gitlab:manage', 'integrations:git:manage'),
      ('integrations:gitlab:use', 'integrations:git:use'),
      ('integrations:gitlab:repo:read', 'integrations:git:repo:read'),
      ('integrations:gitlab:repo:write', 'integrations:git:repo:write'),
      ('integrations:github:view', 'integrations:git:view'),
      ('integrations:github:manage', 'integrations:git:manage'),
      ('integrations:github:use', 'integrations:git:use'),
      ('integrations:github:repo:read', 'integrations:git:repo:read'),
      ('integrations:github:repo:write', 'integrations:git:repo:write')
  ),
  consent_gated_bare(old_scope) AS (
    VALUES
      ('integrations:gitlab:manage'),
      ('integrations:github:manage')
  ),
  consent_gated(old_scope) AS (
    VALUES
      ('nodes:rename'),
      ('nodes:lock'),
      ('nodes:firewall:manage'),
      ('nodes:folders:manage'),
      ('admin:users:folders:manage'),
      ('admin:groups:folders:manage'),
      ('proxy:folders:manage'),
      ('proxy:templates:folders:manage'),
      ('pages:folders:manage'),
      ('ssl:cert:folders:manage'),
      ('notifications:webhooks:folders:manage'),
      ('logs:tokens:delete')
  ),
  entries AS (
    SELECT entry.value AS scope, entry.position
    FROM jsonb_array_elements_text(COALESCE(scopes, '[]'::jsonb)) WITH ORDINALITY AS entry(value, position)
  ),
  matched AS (
    SELECT
      entries.scope,
      entries.position,
      (
        SELECT candidate.old_scope
        FROM (SELECT DISTINCT old_scope FROM retired) AS candidate
        WHERE entries.scope = candidate.old_scope
          OR left(entries.scope, length(candidate.old_scope) + 1) = candidate.old_scope || ':'
        ORDER BY length(candidate.old_scope) DESC
        LIMIT 1
      ) AS old_scope
    FROM entries
  ),
  rewritten AS (
    SELECT matched.scope, matched.position, 0 AS rank
    FROM matched
    WHERE matched.old_scope IS NULL OR keep_retired
    UNION ALL
    SELECT retired.new_scope || substr(matched.scope, length(matched.old_scope) + 1), matched.position, 1
    FROM matched
    JOIN retired ON retired.old_scope = matched.old_scope
    WHERE retired.new_scope IS NOT NULL
      AND NOT (delegated AND matched.old_scope IN (SELECT consent_gated.old_scope FROM consent_gated))
      AND NOT (delegated AND matched.scope IN (SELECT consent_gated_bare.old_scope FROM consent_gated_bare))
  )
  SELECT COALESCE(jsonb_agg(normalized.scope ORDER BY normalized.first_position, normalized.first_rank, normalized.scope), '[]'::jsonb)
  FROM (
    SELECT rewritten.scope, MIN(rewritten.position) AS first_position, MIN(rewritten.rank) AS first_rank
    FROM rewritten
    GROUP BY rewritten.scope
  ) AS normalized;
$$;--> statement-breakpoint

UPDATE "permission_groups"
SET "scopes" = opfield_scope_catalog_merge_0294("scopes", true, false)
WHERE "scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("scopes", true, false);--> statement-breakpoint

UPDATE "users"
SET "additional_scopes" = opfield_scope_catalog_merge_0294("additional_scopes", true, false)
WHERE "additional_scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("additional_scopes", true, false);--> statement-breakpoint

UPDATE "api_tokens"
SET "scopes" = opfield_scope_catalog_merge_0294("scopes", true, false)
WHERE "scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("scopes", true, false);--> statement-breakpoint

UPDATE "oauth_authorization_codes"
SET
  "requested_scopes" = opfield_scope_catalog_merge_0294("requested_scopes", true, true),
  "scopes" = opfield_scope_catalog_merge_0294("scopes", true, true)
WHERE
  "requested_scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("requested_scopes", true, true)
  OR "scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("scopes", true, true);--> statement-breakpoint

UPDATE "oauth_refresh_tokens"
SET "scopes" = opfield_scope_catalog_merge_0294("scopes", true, true)
WHERE "scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("scopes", true, true);--> statement-breakpoint

UPDATE "oauth_access_tokens"
SET "scopes" = opfield_scope_catalog_merge_0294("scopes", true, true)
WHERE "scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("scopes", true, true);--> statement-breakpoint

-- Only calls that can still run are checked against their required scopes; finished history keeps the names it ran
-- with.
UPDATE "ai_run_tool_calls"
SET "required_scopes" = opfield_scope_catalog_merge_0294("required_scopes", false, false)
WHERE "status" IN ('created', 'pending_approval', 'approved', 'running')
  AND "required_scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("required_scopes", false, false);--> statement-breakpoint

UPDATE "sandbox_jobs"
SET "required_scopes" = opfield_scope_catalog_merge_0294("required_scopes", false, false)
WHERE "required_scopes" IS DISTINCT FROM opfield_scope_catalog_merge_0294("required_scopes", false, false);--> statement-breakpoint

DROP FUNCTION opfield_scope_catalog_merge_0294(jsonb, boolean, boolean);
