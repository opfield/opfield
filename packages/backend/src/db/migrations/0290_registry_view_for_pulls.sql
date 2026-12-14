-- Pulling an image with the credentials of a saved Docker registry now needs docker:registries:view. Before, every
-- caller that could pull used the saved registries visible from the target node: the global ones and those of that
-- node. Each stored grant that could pull keeps doing so: it gains docker:registries:view once, here.
--
-- Pulls with a caller's permissions come from docker:containers:create (containers, deployments, archive imports),
-- docker:containers:edit and docker:containers:manage (recreates, image updates, deployment rollouts and promotions),
-- docker:containers:webhooks (deployment webhooks run with the permissions of the account that saved them) and
-- docker:images:pull. A grant gets the view only when a registry saved now was usable with it: a node-limited grant
-- (`<nodeId>`, `<nodeId>/<id>`, `node/<nodeId>`) needs a global registry or one of that node; a broad or folder grant
-- reaches every node. docker:registries:view takes no resource limit, so the grant is broad: it shows registry names
-- and addresses, never their credentials, and a node registry still serves only pulls on its node.
--
-- Built-in groups take their scopes from code and already hold it. Every changed row is written to the audit log as a
-- system action. Re-running changes nothing: a row that holds the view is skipped.
CREATE FUNCTION "opfield_registry_pull_grants_0290"(scopes jsonb) RETURNS jsonb AS $$
  WITH entries AS (
    SELECT entry.value AS scope
    FROM jsonb_array_elements_text(COALESCE(scopes, '[]'::jsonb)) AS entry(value)
  ),
  pulls AS (
    SELECT
      entries.scope,
      CASE WHEN entries.scope = base.name THEN NULL ELSE substr(entries.scope, length(base.name) + 2) END AS target
    FROM entries
    JOIN (
      VALUES
        ('docker:containers:create'),
        ('docker:containers:edit'),
        ('docker:containers:manage'),
        ('docker:containers:webhooks'),
        ('docker:images:pull')
    ) AS base(name)
      ON entries.scope = base.name OR starts_with(entries.scope, base.name || ':')
  ),
  reach AS (
    SELECT
      scope,
      (target IS NULL OR starts_with(target, 'folder/')) AS any_node,
      CASE
        WHEN target IS NULL OR starts_with(target, 'folder/') THEN NULL
        WHEN starts_with(target, 'node/') THEN lower(split_part(target, '/', 2))
        ELSE lower(split_part(target, '/', 1))
      END AS node_id
    FROM pulls
  )
  SELECT COALESCE(jsonb_agg(DISTINCT reach.scope ORDER BY reach.scope), '[]'::jsonb)
  FROM reach
  WHERE EXISTS (
    SELECT 1
    FROM "docker_registries" AS registry
    WHERE reach.any_node OR registry."scope" = 'global' OR lower(registry."node_id"::text) = reach.node_id
  );
$$ LANGUAGE sql STABLE;--> statement-breakpoint

CREATE FUNCTION "opfield_registry_view_needed_0290"(scopes jsonb) RETURNS boolean AS $$
  SELECT NOT (COALESCE(scopes, '[]'::jsonb) ?| ARRAY['docker:registries:view', 'docker:registries:edit', 'docker:registries:delete'])
    AND jsonb_array_length("opfield_registry_pull_grants_0290"(scopes)) > 0;
$$ LANGUAGE sql STABLE;--> statement-breakpoint

CREATE FUNCTION "opfield_registry_view_audit_0290"(scopes jsonb, holder jsonb) RETURNS jsonb AS $$
  SELECT holder || jsonb_build_object(
    'addedScopes', jsonb_build_array('docker:registries:view'),
    'grantedFor', "opfield_registry_pull_grants_0290"(scopes),
    'reason', 'Pulling with saved registry credentials needs docker:registries:view; granted once on upgrade to permissions that already pulled with them'
  );
$$ LANGUAGE sql STABLE;--> statement-breakpoint

WITH changed AS (
  UPDATE "permission_groups"
  SET "scopes" = "scopes" || '["docker:registries:view"]'::jsonb, "updated_at" = now()
  WHERE NOT "is_builtin" AND "opfield_registry_view_needed_0290"("scopes")
  RETURNING "id", "name", "scopes"
)
INSERT INTO "audit_log" ("action", "resource_type", "resource_id", "details")
SELECT 'permissions.upgrade_grant', 'permission_group', "id"::text,
  "opfield_registry_view_audit_0290"("scopes", jsonb_build_object('name', "name"))
FROM changed;--> statement-breakpoint

WITH changed AS (
  UPDATE "users"
  SET "additional_scopes" = "additional_scopes" || '["docker:registries:view"]'::jsonb, "updated_at" = now()
  WHERE "opfield_registry_view_needed_0290"("additional_scopes")
  RETURNING "id", "email", "additional_scopes"
)
INSERT INTO "audit_log" ("action", "resource_type", "resource_id", "details")
SELECT 'permissions.upgrade_grant', 'user', "id"::text,
  "opfield_registry_view_audit_0290"("additional_scopes", jsonb_build_object('email', "email"))
FROM changed;--> statement-breakpoint

WITH changed AS (
  UPDATE "api_tokens"
  SET "scopes" = "scopes" || '["docker:registries:view"]'::jsonb
  WHERE ("expires_at" IS NULL OR "expires_at" > now()) AND "opfield_registry_view_needed_0290"("scopes")
  RETURNING "id", "name", "user_id", "scopes"
)
INSERT INTO "audit_log" ("action", "resource_type", "resource_id", "details")
SELECT 'permissions.upgrade_grant', 'api_token', "id"::text,
  "opfield_registry_view_audit_0290"("scopes", jsonb_build_object('name', "name", 'ownerId', "user_id"))
FROM changed;--> statement-breakpoint

WITH changed AS (
  UPDATE "oauth_authorization_codes"
  SET "scopes" = "scopes" || '["docker:registries:view"]'::jsonb
  WHERE "used_at" IS NULL AND "expires_at" > now() AND "opfield_registry_view_needed_0290"("scopes")
  RETURNING "id", "client_id", "user_id", "scopes"
)
INSERT INTO "audit_log" ("action", "resource_type", "resource_id", "details")
SELECT 'permissions.upgrade_grant', 'oauth_authorization_code', "id"::text,
  "opfield_registry_view_audit_0290"("scopes", jsonb_build_object('clientId', "client_id", 'ownerId', "user_id"))
FROM changed;--> statement-breakpoint

WITH changed AS (
  UPDATE "oauth_refresh_tokens"
  SET "scopes" = "scopes" || '["docker:registries:view"]'::jsonb
  WHERE "revoked_at" IS NULL AND "expires_at" > now() AND "opfield_registry_view_needed_0290"("scopes")
  RETURNING "id", "client_id", "user_id", "scopes"
)
INSERT INTO "audit_log" ("action", "resource_type", "resource_id", "details")
SELECT 'permissions.upgrade_grant', 'oauth_refresh_token', "id"::text,
  "opfield_registry_view_audit_0290"("scopes", jsonb_build_object('clientId', "client_id", 'ownerId', "user_id"))
FROM changed;--> statement-breakpoint

WITH changed AS (
  UPDATE "oauth_access_tokens"
  SET "scopes" = "scopes" || '["docker:registries:view"]'::jsonb
  WHERE "revoked_at" IS NULL
    AND ("expires_at" IS NULL OR "expires_at" > now())
    AND "opfield_registry_view_needed_0290"("scopes")
  RETURNING "id", "client_id", "user_id", "scopes"
)
INSERT INTO "audit_log" ("action", "resource_type", "resource_id", "details")
SELECT 'permissions.upgrade_grant', 'oauth_access_token', "id"::text,
  "opfield_registry_view_audit_0290"("scopes", jsonb_build_object('clientId', "client_id", 'ownerId', "user_id"))
FROM changed;--> statement-breakpoint

DROP FUNCTION "opfield_registry_view_audit_0290"(jsonb, jsonb);--> statement-breakpoint
DROP FUNCTION "opfield_registry_view_needed_0290"(jsonb);--> statement-breakpoint
DROP FUNCTION "opfield_registry_pull_grants_0290"(jsonb);
