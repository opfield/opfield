---
{
  "id": "1o420x9p",
  "file_name": "1o420x9p_permission_scope_migration",
  "tags": [
    "migrations",
    "permissions",
    "rollback",
    "scopes"
  ],
  "layer": "deep",
  "ref": null,
  "created_at": 1796147163794,
  "updated_at": 1796147163794
}
---
When an action gets its own scope (example: migration 0288, nodes:firewall:view/manage), three things lose access unless handled. 1) A grant rule that needs two source scopes in the same stored list (nodes:manage AND integrations:hosting:manage) misses everyone whose two scopes come from different groups or from group + additional scopes; effective access is the union, the migration sees one list. Derive each new scope from a single source scope (nodes:manage -> firewall manage). 2) The startup upsert of built-in groups (`syncPermissionGroupsAtStartup`) rewrites them with this release's catalog right after the migration, so a built-in that should keep the access must list the new scope in `scopes-builtins.ts` (operator lost firewall view on rc.1). 3) A release before the migration drops unknown scopes from custom groups on start, and drizzle never re-runs the migration after a rollback and re-upgrade: add a startup mirror triggered when a stored built-in group lacks a scope this release gives it (`ingress-group-scope-mirror.ts` for 0228, `node-firewall-scope-mirror.ts` for 0288), same rule as the SQL. `migrations.rollback.database.test.ts` catches 3 and pins exact scope lists, so update it with new grants. Also bump `resource-scope-references.test.ts` (count of scopes a node creator receives).
