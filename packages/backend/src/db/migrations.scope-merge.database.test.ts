import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import * as schema from '@/db/schema/index.js';
import {
  ALL_SCOPES,
  canonicalizeScopes,
  extractBaseScope,
  isApiTokenScope,
  isRetiredScope,
  MIGRATION_0294_MERGED_SCOPES,
  replaceRetiredScopes,
  SYSTEM_ADMIN_SCOPES,
  withDelegatedRetiredScopeReplacements,
  withRetiredScopeReplacements,
} from '@/lib/scopes.js';
import { syncPermissionGroupsAtStartup } from '@/lib/startup-scope-sync.js';
import { resolveEffectiveUserAccess } from '@/modules/auth/live-session-user.js';
import { GroupService } from '@/modules/groups/group.service.js';
import { disposableDatabase, migrateDatabase } from './migration-database.test-helpers.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

/** v2.13's scope catalog (ALL_SCOPES and every scope it accepted a qualifier on), to replay its startup. */
const v213 = JSON.parse(readFileSync(new URL('./fixtures/v2.13-scope-catalog.json', import.meta.url), 'utf8')) as {
  allScopes: string[];
  resourceScopable: string[];
};
const V213_SCOPES = new Set(v213.allScopes);
const V213_SCOPABLE = new Set(v213.resourceScopable);
const V213_BY_LENGTH = [...v213.allScopes].sort((a, b) => b.length - a.length);

function v213Base(scope: string): string {
  if (V213_SCOPES.has(scope)) return scope;
  return V213_BY_LENGTH.find((base) => scope.startsWith(`${base}:`) && scope.length > base.length + 1) ?? scope;
}

/** What v2.13 keeps of a stored list: the names (and qualified forms) its catalog knows. */
function v213Canonicalize(scopes: readonly string[]): string[] {
  return [
    ...new Set(
      scopes.filter((scope) => {
        const base = v213Base(scope);
        return V213_SCOPES.has(base) && (scope === base || V213_SCOPABLE.has(base));
      })
    ),
  ].sort();
}

const CATALOG = new Set<string>(ALL_SCOPES);
const CURRENT_BY_LENGTH = [...CATALOG].sort((a, b) => b.length - a.length);
const currentBase = (scope: string) =>
  CURRENT_BY_LENGTH.find((base) => scope === base || scope.startsWith(`${base}:`)) ?? scope;

const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const NODE = id('11');
const FOLDER = id('12');
const ENV = id('13');
const VM = id('14');
const GITLAB = id('15');
const GITHUB = id('16');
const CERT = id('17');

const sorted = (scopes: readonly string[]) => [...scopes].sort();

/** Grants as v2.13 stores them: merged names with every kind of qualifier, and names that stay. */
const GROUP_SCOPES = [
  `nodes:rename:${NODE}`,
  `nodes:firewall:view:${NODE}`,
  `proxy:folders:manage:folder/${FOLDER}`,
  'admin:users:folders:manage',
  `admin:groups:folders:manage:folder/${FOLDER}`,
  `integrations:gitlab:repo:read:${GITLAB}/group/7`,
  `integrations:gitlab:view:${GITLAB}/project/42`,
  `integrations:github:use:${GITHUB}/owner/9`,
  `integrations:github:repo:write:${GITHUB}/repo/1011`,
  `integrations:gitlab:sandbox:clone:${GITLAB}/project/42`,
  `hosting:snapshots:create:${VM}`,
  `hosting:resources:power:node/${NODE}`,
  'docker:tasks',
  'docker:tasks:manage',
  'nodes:backups:execute',
  `pki:cert:deploy:${CERT}`,
  'proxy:view',
];
const USER_SCOPES = [
  'logs:tokens:view',
  `logs:tokens:create:${ENV}`,
  `logs:tokens:delete:folder/${FOLDER}`,
  'status-page:incidents:update',
  'ai:sandbox:tier:medium',
  'ai:sandbox:use',
];
/** A token made by a release before the opf_ prefix, never edited since. */
const TOKEN_SCOPES = ['integrations:gitlab:use', 'storage:credentials:use', 'docker:containers:export', 'proxy:view'];
/** An OAuth/MCP grant: three names whose target needs consent they did not (OAUTH_CONSENT_GATED_MERGES). */
const OAUTH_SCOPES = [
  'integrations:github:view',
  'proxy:raw:write',
  'housekeeping:run',
  'nodes:details',
  `nodes:rename:${NODE}`,
  'admin:users:folders:manage',
  `logs:tokens:delete:${ENV}`,
  // Git manage: gated without a qualifier, converted with one.
  'integrations:gitlab:manage',
  `integrations:github:manage:${GITHUB}/owner/9`,
];
/** Scopes an OAuth client must be given by consent again; groups, users and API tokens keep getting them. */
const CONSENT_TARGETS = ['nodes:manage', 'admin:users', 'logs:tokens:manage'];
const baseOf = (scope: string) => (isRetiredScope(scope) ? null : extractBaseScope(scope));
const PENDING_REQUIRED = ['docker:tasks:manage', 'nodes:lock', 'integrations:gitlab:repo:write'];
const SANDBOX_REQUIRED = [
  'integrations:gitlab:repo:read',
  'integrations:gitlab:sandbox:clone',
  'ai:sandbox:tier:medium',
];

const V213_OAUTH_SCOPES = [
  `nodes:firewall:manage:${NODE}`,
  'pages:folders:manage',
  'notifications:webhooks:folders:manage',
  'domains:folders:manage',
  `integrations:github:use:${GITHUB}`,
  'integrations:github:manage',
  `integrations:gitlab:manage:${GITLAB}/project/42`,
];

const GROUP = id('101');
const USER = id('201');
const TOKEN = id('301');
const CLIENT = 'merge-client';

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL, see migration-database.test-helpers): a v2.13 install (schema through
 * 0293) upgraded through migration 0294 and the first v2.14 start, rolled back by the v2.13 updater (no database
 * restore: v2.13 starts on the migrated schema and drops every name it does not know), and upgraded again.
 */
describe.skipIf(!url)('migration 0294 scope catalog merge on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let pool: pg.Pool;
  let db: DrizzleClient;
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  const column = async (table: string, name: string, where: string, value: unknown) =>
    (await q(`select ${name} as scopes from ${table} where ${where} = $1`, [value])).rows[0].scopes as string[];

  const userAccess = async (userId: string) => {
    const row = (await q('select group_id, additional_scopes, additional_group_ids from users where id = $1', [userId]))
      .rows[0];
    return (await resolveEffectiveUserAccess(db, row.group_id, row.additional_scopes, row.additional_group_ids)).scopes;
  };
  const tokenAccess = async () =>
    canonicalizeScopes((await column('api_tokens', 'scopes', 'id', TOKEN)).filter(isApiTokenScope));

  /** What v2.13 grants the user: its catalog over group and additional scopes. */
  const v213UserAccess = async () => {
    const row = (await q('select group_id, additional_scopes from users where id = $1', [USER])).rows[0];
    const group = await column('permission_groups', 'scopes', 'id', row.group_id);
    return v213Canonicalize([...group, ...row.additional_scopes]);
  };

  /** v2.13's start on the migrated schema: its built-in set, then every custom group on its own catalog. */
  const startV213 = async () => {
    await q(`update permission_groups set scopes = $1 where name = 'system-admin'`, [JSON.stringify(v213.allScopes)]);
    for (const row of (await q('select id, scopes from permission_groups where is_builtin = false')).rows) {
      await q('update permission_groups set scopes = $1 where id = $2', [
        JSON.stringify(v213Canonicalize(row.scopes)),
        row.id,
      ]);
    }
  };

  let seededV213: string[];

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'scope_merge');
    pool = database.pool;
    db = drizzle(pool, { schema });
    await migrateDatabase(pool, '0293_availability_lease_signer_alerts');

    await q(
      `insert into permission_groups (name, is_builtin, scopes) values ('system-admin', true, $1)
       on conflict (name) do update set scopes = excluded.scopes, is_builtin = true`,
      [JSON.stringify(v213.allScopes)]
    );
    await q('insert into permission_groups (id, name, scopes) values ($1, $2, $3)', [
      GROUP,
      'custom-merge',
      JSON.stringify(GROUP_SCOPES),
    ]);
    await q(
      `insert into users (id, group_id, email, name, additional_scopes) values ($1, $2, 'merge@test.local', 'Merge', $3)`,
      [USER, GROUP, JSON.stringify(USER_SCOPES)]
    );
    await q(
      `insert into api_tokens (id, user_id, name, token_hash, token_prefix, scopes)
       values ($1, $2, 'legacy', 'hash', 'gw_legacy', $3)`,
      [TOKEN, USER, JSON.stringify(TOKEN_SCOPES)]
    );
    await q('insert into oauth_clients (client_id, client_name, redirect_uris) values ($1, $2, $3)', [
      CLIENT,
      'MCP client',
      JSON.stringify(['https://client.example.com/callback']),
    ]);
    await q(
      `insert into oauth_authorization_codes
         (code_hash, client_id, user_id, redirect_uri, code_challenge, requested_scopes, scopes, expires_at)
       values ('code', $1, $2, 'https://client.example.com/callback', 'challenge', $3, $3, now() + interval '5 minutes')`,
      [CLIENT, USER, JSON.stringify(OAUTH_SCOPES)]
    );
    await q(
      `insert into oauth_refresh_tokens (token_hash, token_prefix, client_id, user_id, scopes, expires_at)
       values ('refresh', 'opr_test', $1, $2, $3, now() + interval '30 days')`,
      [CLIENT, USER, JSON.stringify(OAUTH_SCOPES)]
    );
    await q(
      `insert into oauth_access_tokens (token_hash, token_prefix, client_id, user_id, scopes, expires_at)
       values ('access', 'opa_test', $1, $2, $3, now() + interval '1 hour')`,
      [CLIENT, USER, JSON.stringify(OAUTH_SCOPES)]
    );
    const conversation = (
      await q(`insert into ai_conversations (user_id, title) values ($1, 'Merge') returning id`, [USER])
    ).rows[0].id;
    const run = (
      await q(
        `insert into ai_runs (conversation_id, user_id, client_command_id, status) values ($1, $2, 'c1', 'completed')
         returning id`,
        [conversation, USER]
      )
    ).rows[0].id;
    await q(
      `insert into ai_run_tool_calls
         (id, run_id, conversation_id, tool_call_id, tool_name, classification, approval_policy, required_scopes, status)
       values ($1, $3, $4, 'pending', 'manage_node', 'update', 'requires_approval', $5, 'pending_approval'),
              ($2, $3, $4, 'done', 'manage_node', 'update', 'requires_approval', $5, 'completed')`,
      [id('401'), id('402'), run, conversation, JSON.stringify(PENDING_REQUIRED)]
    );
    await q(
      `insert into sandbox_jobs
         (id, user_id, kind, runtime, resource_tier, requested_ttl_seconds, effective_ttl_seconds, required_scopes)
       values ($1, $2, 'git_clone', 'gvisor', 'medium', 600, 600, $3)`,
      [id('501'), USER, JSON.stringify(SANDBOX_REQUIRED)]
    );
    seededV213 = await v213UserAccess();

    await migrateDatabase(pool);
  }, 180_000);

  afterAll(async () => {
    await database?.drop();
  });

  it('keeps every merged name next to its replacements in every grant store, qualifiers included', async () => {
    const expectGrant = async (scopes: string[], seeded: string[]) =>
      expect(sorted(scopes)).toEqual(sorted(withRetiredScopeReplacements(seeded)));
    await expectGrant(await column('permission_groups', 'scopes', 'id', GROUP), GROUP_SCOPES);
    await expectGrant(await column('users', 'additional_scopes', 'id', USER), USER_SCOPES);
    await expectGrant(await column('api_tokens', 'scopes', 'id', TOKEN), TOKEN_SCOPES);
    // OAuth credentials keep the gated names without their targets; everything else is converted as for grants.
    const oauthGrants = [
      await column('oauth_authorization_codes', 'scopes', 'client_id', CLIENT),
      await column('oauth_authorization_codes', 'requested_scopes', 'client_id', CLIENT),
      await column('oauth_refresh_tokens', 'scopes', 'client_id', CLIENT),
      await column('oauth_access_tokens', 'scopes', 'client_id', CLIENT),
    ];
    for (const scopes of oauthGrants) {
      expect(sorted(scopes)).toEqual(sorted(withDelegatedRetiredScopeReplacements(OAUTH_SCOPES)));
      expect(scopes).toEqual(expect.arrayContaining([...OAUTH_SCOPES, 'integrations:git:view', 'proxy:advanced']));
      expect(scopes.filter((scope) => CONSENT_TARGETS.includes(baseOf(scope) ?? ''))).toEqual([]);
      expect(scopes.filter((scope) => baseOf(scope) === 'integrations:git:manage')).toEqual([
        `integrations:git:manage:${GITHUB}/owner/9`,
      ]);
    }
    // Groups and users still gain the same targets.
    expect(await column('permission_groups', 'scopes', 'id', GROUP)).toEqual(
      expect.arrayContaining([`nodes:manage:${NODE}`, 'admin:users'])
    );
    expect(await column('users', 'additional_scopes', 'id', USER)).toEqual(
      expect.arrayContaining([`logs:tokens:manage:folder/${FOLDER}`])
    );
    // The built-in group v2.13 wrote is converted the same way before this release rewrites it.
    const builtin = await column('permission_groups', 'scopes', 'name', 'system-admin');
    await expectGrant(builtin, v213.allScopes);

    // Spot checks of the qualifiers.
    const group = await column('permission_groups', 'scopes', 'id', GROUP);
    expect(group).toEqual(
      expect.arrayContaining([
        `nodes:manage:${NODE}`,
        `nodes:details:${NODE}`,
        `proxy:edit:folder/${FOLDER}`,
        'admin:users',
        `admin:groups:folder/${FOLDER}`,
        `integrations:git:repo:read:${GITLAB}/group/7`,
        `integrations:git:view:${GITLAB}/project/42`,
        `integrations:git:use:${GITHUB}/owner/9`,
        `integrations:git:repo:write:${GITHUB}/repo/1011`,
        `hosting:snapshots:manage:${VM}`,
        `hosting:resources:manage:node/${NODE}`,
        `pki:cert:view:${CERT}`,
      ])
    );
    // The sandbox clone keeps its GitLab name, and nothing is invented for dropped names.
    expect(group.filter((scope) => scope.includes('sandbox:clone'))).toEqual([
      `integrations:gitlab:sandbox:clone:${GITLAB}/project/42`,
    ]);
  });

  it('replaces required-scope lists of pending work only', async () => {
    const calls = (await q('select tool_call_id, required_scopes from ai_run_tool_calls order by tool_call_id')).rows;
    expect(calls).toEqual([
      { tool_call_id: 'done', required_scopes: PENDING_REQUIRED },
      { tool_call_id: 'pending', required_scopes: replaceRetiredScopes(PENDING_REQUIRED) },
    ]);
    expect(replaceRetiredScopes(PENDING_REQUIRED)).toEqual(['nodes:manage', 'integrations:git:repo:write']);
    expect(await column('sandbox_jobs', 'required_scopes', 'id', id('501'))).toEqual([
      'integrations:git:repo:read',
      'integrations:gitlab:sandbox:clone',
      'ai:sandbox:use',
    ]);
  });

  it('grants exactly the replacements in v2.14 and nothing through the merged names', async () => {
    await syncPermissionGroupsAtStartup(db, 'standard');
    const access = await userAccess(USER);
    expect(access.filter(isRetiredScope)).toEqual([]);
    const expected = canonicalizeScopes(replaceRetiredScopes([...GROUP_SCOPES, ...USER_SCOPES]));
    expect(access).toEqual(expect.arrayContaining(expected));
    // No widening: an unqualified scope only where a replacement is unqualified, a qualified one only on a base the
    // replacements qualify (folder grants may expand to what the folder holds).
    const qualifiedBases = new Set(expected.filter((scope) => !CATALOG.has(scope)).map(currentBase));
    for (const scope of access) {
      if (CATALOG.has(scope)) expect(expected, scope).toContain(scope);
      else expect(qualifiedBases.has(currentBase(scope)), scope).toBe(true);
    }
    for (const broad of ['nodes:manage', 'proxy:edit', 'integrations:git:repo:read', 'hosting:snapshots:manage'])
      expect(access, broad).not.toContain(broad);
    expect(await tokenAccess()).toEqual(
      sorted(['integrations:git:use', 'storage:objects:write', 'docker:containers:files:read', 'proxy:view'])
    );
    // The built-in group is this release's set again.
    expect(sorted(await column('permission_groups', 'scopes', 'name', 'system-admin'))).toEqual(
      sorted(SYSTEM_ADMIN_SCOPES)
    );
    // Custom groups keep the merged names for a rollback.
    expect(await column('permission_groups', 'scopes', 'id', GROUP)).toEqual(expect.arrayContaining(GROUP_SCOPES));
  });

  const SAVED_ON_V214 = [
    `domains:edit:${id('901')}`,
    'nodes:manage',
    `integrations:git:repo:read:${GITLAB}`,
    'housekeeping:manage',
  ];
  /** What v2.13 must still grant from the group saved on v2.14. */
  const V213_OF_SAVED = [
    `domains:delete:${id('901')}`,
    `domains:edit:${id('901')}`,
    'nodes:rename',
    'nodes:lock',
    'nodes:firewall:manage',
    'nodes:manage',
    `integrations:gitlab:repo:read:${GITLAB}`,
    `integrations:github:repo:read:${GITLAB}`,
    'housekeeping:run',
    'housekeeping:configure',
  ];

  it('stores a group saved on v2.14 with the v2.13 names merged into its scopes and shows only the current ones', async () => {
    await q(`insert into permission_groups (id, name, scopes) values ($1, 'saved-on-v214', '[]')`, [id('104')]);
    const groups = new GroupService(db, {} as never, {} as never);
    const updated = await groups.updateGroup(id('104'), { scopes: SAVED_ON_V214 });
    expect([...updated.scopes].sort()).toEqual(canonicalizeScopes(SAVED_ON_V214));
    const stored = await column('permission_groups', 'scopes', 'id', id('104'));
    expect(canonicalizeScopes(stored)).toEqual(canonicalizeScopes(SAVED_ON_V214));
    expect(v213Canonicalize(stored)).toEqual(expect.arrayContaining(V213_OF_SAVED));
  });

  it('keeps every grant after a rollback to v2.13 and converts what v2.13 writes on the next start', async () => {
    await startV213();
    // A group changed on v2.14 keeps on v2.13 what it gives on v2.14.
    expect(v213Canonicalize(await column('permission_groups', 'scopes', 'id', id('104')))).toEqual(
      expect.arrayContaining(V213_OF_SAVED)
    );
    // v2.13 still finds all of its own names. On top it sees only replacements it already knew.
    const rolledBack = await v213UserAccess();
    expect(rolledBack).toEqual(expect.arrayContaining(seededV213));
    const targets = new Set(Object.values(MIGRATION_0294_MERGED_SCOPES).flat());
    expect(rolledBack.filter((scope) => !seededV213.includes(scope) && !targets.has(v213Base(scope)))).toEqual([]);
    // It drops the five names it does not know.
    expect(rolledBack.some((scope) => v213Base(scope) === 'hosting:snapshots:manage')).toBe(false);

    // v2.13 writes grants with its names before the next upgrade.
    await q(`insert into permission_groups (id, name, scopes) values ($1, 'made-on-v213', $2)`, [
      id('102'),
      JSON.stringify([`nodes:lock:${NODE}`, 'housekeeping:configure', `integrations:gitlab:manage:${GITLAB}`]),
    ]);
    await q(`update users set additional_group_ids = array[$1::uuid] where id = $2`, [id('102'), USER]);
    // v2.13.11 writes nodes:firewall:view next to nodes:firewall:manage: on the group saved on v2.14 (which holds
    // nodes:manage) and on a group whose nodes:manage is limited to a folder.
    await q(`update permission_groups set scopes = scopes || $2::jsonb where id = $1`, [
      id('104'),
      JSON.stringify(['nodes:firewall:view', `nodes:firewall:view:${NODE}`]),
    ]);
    await q(`insert into permission_groups (id, name, scopes) values ($1, 'folder-nodes-on-v213', $2)`, [
      id('105'),
      JSON.stringify([`nodes:manage:folder/${FOLDER}`, `nodes:firewall:view:${NODE}`]),
    ]);
    // And an MCP client authorized on v2.13.
    await q(
      `insert into oauth_access_tokens (token_hash, token_prefix, client_id, user_id, scopes, expires_at)
       values ('access-v213', 'opa_v213', $1, $2, $3, now() + interval '1 hour')`,
      [CLIENT, USER, JSON.stringify(V213_OAUTH_SCOPES)]
    );
    // And queues work whose required scopes use its names: a pending tool call, a finished one and a sandbox job.
    const { run_id: run, conversation_id: conversation } = (
      await q('select run_id, conversation_id from ai_run_tool_calls where id = $1', [id('401')])
    ).rows[0];
    await q(
      `insert into ai_run_tool_calls
         (id, run_id, conversation_id, tool_call_id, tool_name, classification, approval_policy, required_scopes, status)
       values ($1, $3, $4, 'pending-v213', 'manage_node', 'update', 'requires_approval', $5, 'approved'),
              ($2, $3, $4, 'done-v213', 'manage_node', 'update', 'requires_approval', $5, 'completed')`,
      [id('403'), id('404'), run, conversation, JSON.stringify(PENDING_REQUIRED)]
    );
    await q(
      `insert into sandbox_jobs
         (id, user_id, kind, runtime, resource_tier, requested_ttl_seconds, effective_ttl_seconds, required_scopes)
       values ($1, $2, 'git_clone', 'gvisor', 'medium', 600, 600, $3)`,
      [id('502'), USER, JSON.stringify(SANDBOX_REQUIRED)]
    );

    await migrateDatabase(pool);
    await syncPermissionGroupsAtStartup(db, 'standard');
    const reupgraded = await userAccess(USER);
    expect(reupgraded).toEqual(
      expect.arrayContaining([`nodes:manage:${NODE}`, 'housekeeping:manage', `integrations:git:manage:${GITLAB}`])
    );
    expect(reupgraded.filter(isRetiredScope)).toEqual([]);
    expect(await column('permission_groups', 'scopes', 'id', id('102'))).toEqual(
      expect.arrayContaining([`nodes:lock:${NODE}`, 'housekeeping:configure'])
    );
    // The client keeps its v2.13 names and gets the targets that need no new consent only.
    const v213Client = (await q(`select scopes from oauth_access_tokens where token_hash = 'access-v213'`)).rows[0]
      .scopes as string[];
    expect(sorted(v213Client)).toEqual(
      sorted([
        ...V213_OAUTH_SCOPES,
        'domains:edit',
        `integrations:git:use:${GITHUB}`,
        `integrations:git:manage:${GITLAB}/project/42`,
      ])
    );
    // nodes:manage already covers nodes:details, bare and on a node: no explicit duplicate is written.
    const saved = await column('permission_groups', 'scopes', 'id', id('104'));
    expect(saved.filter((scope) => scope.startsWith('nodes:details'))).toEqual([]);
    // A folder grant does not cover a node grant: the converted node grant stays.
    expect(await column('permission_groups', 'scopes', 'id', id('105'))).toEqual(
      expect.arrayContaining([`nodes:details:${NODE}`, `nodes:manage:folder/${FOLDER}`])
    );
    // Work v2.13 queued is checked against the current names, so it is not cancelled; history keeps its names.
    expect(await column('ai_run_tool_calls', 'required_scopes', 'id', id('403'))).toEqual(
      replaceRetiredScopes(PENDING_REQUIRED)
    );
    expect(await column('ai_run_tool_calls', 'required_scopes', 'id', id('404'))).toEqual(PENDING_REQUIRED);
    expect(await column('sandbox_jobs', 'required_scopes', 'id', id('502'))).toEqual([
      'integrations:git:repo:read',
      'integrations:gitlab:sandbox:clone',
      'ai:sandbox:use',
    ]);
  });
});
