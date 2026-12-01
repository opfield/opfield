-- A node's provider firewall gets its own permissions: nodes:firewall:view and nodes:firewall:manage, limited by node
-- like the other node permissions. Reading it used to take nodes:config:view (or nodes:manage, which includes it) and
-- changing it nodes:manage together with integrations:hosting:manage. Every holder keeps that access: the same node
-- limit is copied from the permission it came from.
CREATE FUNCTION "opfield_grant_node_firewall_scopes_0288"(scopes jsonb) RETURNS jsonb AS $$
  WITH entries AS (
    SELECT entry.value AS scope
    FROM jsonb_array_elements_text(COALESCE(scopes, '[]'::jsonb)) AS entry(value)
  ),
  hosting AS (
    SELECT EXISTS (
      SELECT 1 FROM entries
      WHERE scope = 'integrations:hosting:manage' OR scope LIKE 'integrations:hosting:manage:%'
    ) AS manages
  ),
  added AS (
    SELECT 'nodes:firewall:view' || substr(scope, length('nodes:config:view') + 1) AS scope
    FROM entries
    WHERE scope = 'nodes:config:view' OR scope LIKE 'nodes:config:view:%'
    UNION
    SELECT 'nodes:firewall:view' || substr(scope, length('nodes:manage') + 1)
    FROM entries
    WHERE scope = 'nodes:manage' OR scope LIKE 'nodes:manage:%'
    UNION
    SELECT 'nodes:firewall:manage' || substr(scope, length('nodes:manage') + 1)
    FROM entries, hosting
    WHERE hosting.manages AND (scope = 'nodes:manage' OR scope LIKE 'nodes:manage:%')
  )
  SELECT COALESCE(scopes, '[]'::jsonb) || COALESCE(
    (SELECT jsonb_agg(added.scope ORDER BY added.scope) FROM added
      WHERE NOT EXISTS (SELECT 1 FROM entries WHERE entries.scope = added.scope)),
    '[]'::jsonb
  );
$$ LANGUAGE sql IMMUTABLE;--> statement-breakpoint

UPDATE "permission_groups"
SET "scopes" = "opfield_grant_node_firewall_scopes_0288"("scopes")
WHERE "scopes" IS DISTINCT FROM "opfield_grant_node_firewall_scopes_0288"("scopes");--> statement-breakpoint

UPDATE "users"
SET "additional_scopes" = "opfield_grant_node_firewall_scopes_0288"("additional_scopes")
WHERE "additional_scopes" IS DISTINCT FROM "opfield_grant_node_firewall_scopes_0288"("additional_scopes");--> statement-breakpoint

UPDATE "api_tokens"
SET "scopes" = "opfield_grant_node_firewall_scopes_0288"("scopes")
WHERE "scopes" IS DISTINCT FROM "opfield_grant_node_firewall_scopes_0288"("scopes");--> statement-breakpoint

UPDATE "oauth_refresh_tokens"
SET "scopes" = "opfield_grant_node_firewall_scopes_0288"("scopes")
WHERE "scopes" IS DISTINCT FROM "opfield_grant_node_firewall_scopes_0288"("scopes");--> statement-breakpoint

UPDATE "oauth_access_tokens"
SET "scopes" = "opfield_grant_node_firewall_scopes_0288"("scopes")
WHERE "scopes" IS DISTINCT FROM "opfield_grant_node_firewall_scopes_0288"("scopes");--> statement-breakpoint

DROP FUNCTION "opfield_grant_node_firewall_scopes_0288"(jsonb);
