/**
 * Scope names retired by the v2.11 catalog cleanup, mapped to their replacements.
 *
 * Migration 0200_scope_catalog_cleanup added the replacements to stored grants and kept the retired
 * names next to them, so a release before v2.11 that an updater rolls back to still reads its own
 * names (`withRetiredScopeReplacements`). Clients, scripts, and MCP agents keep sending the old names
 * for a while, so inbound scope lists (OAuth authorize, API token create/update, group create/update,
 * user additional scopes, OAuth authorization edits) are canonicalized with this table before
 * validation. The mapping preserves resource, folder, and node qualifiers: `old:<suffix>` becomes
 * `new:<suffix>`. An empty replacement list drops the scope.
 *
 * Never consult this table while checking permissions: `hasScope` stays on the canonical catalog and
 * a stored retired name grants nothing (`isValidBaseScope` rejects it).
 *
 * This table mirrors migration 0200 as it was written. Some of its targets were retired again in v2.14
 * (`integrations:gitlab:*`, `logs:tokens:*`, ...); RETIRED_SCOPE_REPLACEMENTS resolves every chain to
 * the current names.
 */
export const MIGRATION_0200_RETIRED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  // Never enforced.
  'ssl:cert:revoke': [],
  'ssl:cert:export': [],
  // Notifications use one view and one manage scope per area.
  'notifications:view': ['notifications:alerts:view', 'notifications:webhooks:view'],
  'notifications:manage': ['notifications:alerts:manage', 'notifications:webhooks:manage'],
  'notifications:alerts:create': ['notifications:alerts:manage'],
  'notifications:alerts:edit': ['notifications:alerts:manage'],
  'notifications:alerts:delete': ['notifications:alerts:manage'],
  'notifications:webhooks:create': ['notifications:webhooks:manage'],
  'notifications:webhooks:edit': ['notifications:webhooks:manage'],
  'notifications:webhooks:delete': ['notifications:webhooks:manage'],
  'notifications:deliveries:view': ['notifications:webhooks:view'],
  // The logging catch-all expands to every logging scope of v2.11.
  'logs:manage': [
    'logs:environments:view',
    'logs:environments:create',
    'logs:environments:edit',
    'logs:environments:delete',
    'logs:environments:folders:manage',
    'logs:tokens:view',
    'logs:tokens:create',
    'logs:tokens:delete',
    'logs:schemas:view',
    'logs:schemas:create',
    'logs:schemas:edit',
    'logs:schemas:delete',
    'logs:schemas:folders:manage',
    'logs:read',
  ],
  // Duplicate and recreate require environment and secrets; node addresses require nodes:manage.
  'docker:containers:config': [],
  // General node control: nginx config, secure runtime, service address, hosting power and restore.
  'nodes:config:edit': ['nodes:manage'],
  // One CA view scope, qualifiable by CA ID.
  'pki:ca:view:root': ['pki:ca:view'],
  'pki:ca:view:intermediate': ['pki:ca:view'],
  // Git providers share view, manage, use, repo:read, and repo:write.
  'integrations:gitlab:sync': ['integrations:gitlab:manage'],
  'integrations:gitlab:system': ['integrations:gitlab:use'],
  // Listing projects is connector metadata; repository content, pipelines, and variable keys are repo:read.
  'integrations:gitlab:projects:view': ['integrations:gitlab:view'],
  'integrations:gitlab:ci:view': ['integrations:gitlab:repo:read'],
  // Variable values are secrets and now need repo:write; variables:view holders deliberately lose them.
  'integrations:gitlab:variables:view': ['integrations:gitlab:repo:read'],
  'integrations:gitlab:ci:edit': ['integrations:gitlab:repo:write'],
  'integrations:gitlab:variables:edit': ['integrations:gitlab:repo:write'],
  'integrations:gitlab:variables:delete': ['integrations:gitlab:repo:write'],
  'integrations:gitlab:webhooks:manage': ['integrations:gitlab:repo:write'],
  'integrations:gitlab:registry:manage': ['integrations:gitlab:repo:write'],
  'integrations:github:sync': ['integrations:github:manage'],
  'integrations:github:system': ['integrations:github:use'],
  'integrations:git:sync': ['integrations:git:manage'],
  'integrations:git:system': ['integrations:git:use'],
  // Proxy: raw toggling is part of raw writes; both bypasses are one unrestricted scope.
  'proxy:raw:toggle': [],
  'proxy:advanced:bypass': ['proxy:unrestricted'],
  'proxy:raw:bypass': ['proxy:unrestricted'],
  'proxy:templates:create': ['proxy:templates:manage'],
  'proxy:templates:edit': ['proxy:templates:manage'],
  'proxy:templates:delete': ['proxy:templates:manage'],
  // Docker folders cover every Docker resource type, not only containers.
  'docker:containers:folders:manage': ['docker:folders:manage'],
};

/**
 * Scope names merged into others in v2.14 (migration 0294_scope_catalog_merge), mapped to their replacements. Like
 * the v2.11 names, stored grants keep them next to their replacements so a v2.13 release an updater rolls back to
 * still reads its own names, and inbound scope lists rewrite them (qualifiers preserved). An empty list drops the
 * name: the capability is now checked on the resource itself.
 */
export const MIGRATION_0294_MERGED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  // Writing objects covers handing a bucket to a backup; reads (restore, staging, copy source) check objects:read.
  'storage:credentials:use': ['storage:objects:write'],
  // The backup runner is chosen by whoever manages backups; storage copies check their source and destination.
  'nodes:backups:execute': [],
  // Whoever edits a section manages its folders.
  'storage:folders:manage': ['storage:edit'],
  'pki:ca:folders:manage': ['pki:ca:edit'],
  'pki:templates:folders:manage': ['pki:templates:edit'],
  'domains:folders:manage': ['domains:edit'],
  'proxy:folders:manage': ['proxy:edit'],
  'proxy:templates:folders:manage': ['proxy:templates:manage'],
  'pages:folders:manage': ['pages:edit'],
  'ssl:cert:folders:manage': ['ssl:cert:issue'],
  'acl:folders:manage': ['acl:edit'],
  'nodes:folders:manage': ['nodes:manage'],
  'apps:folders:manage': ['apps:edit'],
  'admin:users:folders:manage': ['admin:users'],
  'admin:groups:folders:manage': ['admin:groups'],
  'databases:folders:manage': ['databases:edit'],
  'notifications:alerts:folders:manage': ['notifications:alerts:manage'],
  'notifications:webhooks:folders:manage': ['notifications:webhooks:manage'],
  'logs:environments:folders:manage': ['logs:environments:edit'],
  'logs:schemas:folders:manage': ['logs:schemas:edit'],
  // Deleting is part of editing.
  'pki:templates:delete': ['pki:templates:edit'],
  'domains:delete': ['domains:edit'],
  'acl:delete': ['acl:edit'],
  'docker:networks:delete': ['docker:networks:edit'],
  'docker:registries:delete': ['docker:registries:edit'],
  'logs:environments:delete': ['logs:environments:edit'],
  'logs:schemas:delete': ['logs:schemas:edit'],
  // Linking an internal certificate needs its view (the key is never handed out) and the Route or SSL edit.
  'pki:cert:deploy': ['pki:cert:view'],
  // One scope for everything written into nginx by hand: snippets and raw config.
  'proxy:raw:write': ['proxy:advanced'],
  'pages:deployments:manage': ['pages:deploy'],
  'pages:tags:manage': ['pages:deploy'],
  'pages:tokens:manage': ['pages:edit'],
  'nodes:rename': ['nodes:manage'],
  'nodes:lock': ['nodes:manage'],
  'nodes:firewall:view': ['nodes:details'],
  'nodes:firewall:manage': ['nodes:manage'],
  'integrations:cloudflare:sync': ['integrations:cloudflare:view'],
  'hosting:resources:power': ['hosting:resources:manage'],
  'hosting:resources:resize': ['hosting:resources:manage'],
  'hosting:resources:recover': ['hosting:resources:manage'],
  'hosting:snapshots:create': ['hosting:snapshots:manage'],
  'hosting:snapshots:delete': ['hosting:snapshots:manage'],
  'hosting:snapshots:folders:manage': ['hosting:snapshots:manage'],
  'housekeeping:run': ['housekeeping:manage'],
  'housekeeping:configure': ['housekeeping:manage'],
  'ai:skills:manage': ['feat:ai:configure'],
  'ai:sandbox:tier:medium': ['ai:sandbox:use'],
  'ai:sandbox:manage': ['feat:ai:configure'],
  'inference:models:manage': ['inference:providers:manage'],
  'docker:containers:export': ['docker:containers:files:read'],
  'docker:containers:migrate': ['docker:containers:manage'],
  'docker:volumes:export': ['docker:volumes:files:read'],
  // A Docker task is visible and cancellable through the resource it acts on.
  'docker:tasks': [],
  'docker:tasks:manage': [],
  // The token list is part of the environment view; issuing and revoking is one scope.
  'logs:tokens:view': ['logs:environments:view'],
  'logs:tokens:create': ['logs:tokens:manage'],
  'logs:tokens:delete': ['logs:tokens:manage'],
  'status-page:incidents:create': ['status-page:incidents:manage'],
  'status-page:incidents:update': ['status-page:incidents:manage'],
  'status-page:incidents:resolve': ['status-page:incidents:manage'],
  'status-page:incidents:delete': ['status-page:incidents:manage'],
  // One set of Git scopes for every provider; the connector tells the provider. The GitLab sandbox clone stays.
  'integrations:gitlab:view': ['integrations:git:view'],
  'integrations:gitlab:manage': ['integrations:git:manage'],
  'integrations:gitlab:use': ['integrations:git:use'],
  'integrations:gitlab:repo:read': ['integrations:git:repo:read'],
  'integrations:gitlab:repo:write': ['integrations:git:repo:write'],
  'integrations:github:view': ['integrations:git:view'],
  'integrations:github:manage': ['integrations:git:manage'],
  'integrations:github:use': ['integrations:git:use'],
  'integrations:github:repo:read': ['integrations:git:repo:read'],
  'integrations:github:repo:write': ['integrations:git:repo:write'],
};

/**
 * Names retired after v2.11 without a migration of their own: inbound scope lists rewrite or drop them like the
 * v2.11 names, and a stored grant of one grants nothing (it is not in the catalog).
 */
const LATER_RETIRED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  // Hosting top-up invoices were removed in 2.12 (the endpoint answers 410); stored grants of it grant nothing.
  'hosting:billing:topup': [],
};

const RETIRED_TABLES: ReadonlyArray<Readonly<Record<string, readonly string[]>>> = [
  MIGRATION_0200_RETIRED_SCOPES,
  LATER_RETIRED_SCOPES,
  MIGRATION_0294_MERGED_SCOPES,
];

/**
 * Merged names whose 0294 target an OAuth/MCP client must get explicit consent for while the name itself did not
 * need it. A delegated credential (an OAuth authorization code, access or refresh token) holding one keeps the name,
 * which grants nothing in this release, and does not gain the target: the client has to ask for it again. Mirrors
 * the consent_gated list of migration 0294. Users, groups and API tokens are converted as before.
 */
export const OAUTH_CONSENT_GATED_MERGES: readonly string[] = [
  'nodes:rename',
  'nodes:lock',
  'nodes:firewall:manage',
  'nodes:folders:manage',
  'admin:users:folders:manage',
  'admin:groups:folders:manage',
  'proxy:folders:manage',
  'proxy:templates:folders:manage',
  'pages:folders:manage',
  'ssl:cert:folders:manage',
  'notifications:webhooks:folders:manage',
  'logs:tokens:delete',
];
const OAUTH_CONSENT_GATED_MERGE_SET = new Set<string>(OAUTH_CONSENT_GATED_MERGES);

/**
 * Merged names gated like OAUTH_CONSENT_GATED_MERGES only when granted without a qualifier: a delegated credential
 * holding one on a Git connector, group, owner or repository gains the target with the same qualifier. Mirrors the
 * consent_gated_bare list of migration 0294.
 */
export const OAUTH_CONSENT_GATED_BARE_MERGES: readonly string[] = [
  'integrations:gitlab:manage',
  'integrations:github:manage',
];
const OAUTH_CONSENT_GATED_BARE_SET = new Set<string>([
  ...OAUTH_CONSENT_GATED_MERGES,
  ...OAUTH_CONSENT_GATED_BARE_MERGES,
]);

/**
 * Rewrite one name through every table until it is current (a v2.11 target merged again in v2.14). A name in `stop`
 * is not rewritten: on its own it has no replacements, and reached from an older name it stays as it is.
 */
function resolveReplacements(
  scope: string,
  seen: ReadonlySet<string> = new Set(),
  stop: ReadonlySet<string> = new Set()
): string[] {
  for (const table of [...RETIRED_TABLES].reverse()) {
    if (!Object.hasOwn(table, scope)) continue;
    if (seen.has(scope)) throw new Error(`Retired scope cycle at ${scope}`);
    if (stop.has(scope)) return seen.size === 0 ? [] : [scope];
    const next = new Set([...seen, scope]);
    return [...new Set(table[scope].flatMap((replacement) => resolveReplacements(replacement, next, stop)))];
  }
  return [scope];
}

/**
 * Every retired name with its current replacements: the v2.11 cleanup (migration 0200), the names retired since,
 * and the v2.14 merge (migration 0294), each chain resolved to names in today's catalog.
 */
export const RETIRED_SCOPE_REPLACEMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(
    RETIRED_TABLES.flatMap((table) => Object.keys(table)).map((scope) => [scope, resolveReplacements(scope)])
  )
);

/**
 * RETIRED_SCOPE_REPLACEMENTS for a delegated credential: the OAUTH_CONSENT_GATED_MERGES names are not rewritten, and
 * for a scope without a qualifier the OAUTH_CONSENT_GATED_BARE_MERGES names neither.
 */
const delegatedReplacements = (stop: ReadonlySet<string>): Readonly<Record<string, readonly string[]>> =>
  Object.freeze(
    Object.fromEntries(
      Object.keys(RETIRED_SCOPE_REPLACEMENTS).map((scope) => [scope, resolveReplacements(scope, new Set(), stop)])
    )
  );
const DELEGATED_RETIRED_SCOPE_REPLACEMENTS = delegatedReplacements(OAUTH_CONSENT_GATED_MERGE_SET);
const DELEGATED_BARE_RETIRED_SCOPE_REPLACEMENTS = delegatedReplacements(OAUTH_CONSENT_GATED_BARE_SET);

const RETIRED_SCOPES_BY_LENGTH = Object.keys(RETIRED_SCOPE_REPLACEMENTS).sort((a, b) => b.length - a.length);

/** The retired scope name a scope string starts with, if any (longest match, qualifier-aware). */
export function retiredScopeBase(scope: string): string | null {
  for (const retired of RETIRED_SCOPES_BY_LENGTH) {
    if (scope === retired || scope.startsWith(`${retired}:`)) return retired;
  }
  return null;
}

/** Rewrite retired scope names to their replacements, preserving qualifiers. Unknown scopes pass through. */
export function replaceRetiredScopes(scopes: readonly string[]): string[] {
  return replaceRetiredScopesWith(scopes, RETIRED_SCOPE_REPLACEMENTS);
}

function replaceRetiredScopesWith(
  scopes: readonly string[],
  replacements: Readonly<Record<string, readonly string[]>>,
  bareReplacements: Readonly<Record<string, readonly string[]>> = replacements
): string[] {
  const result: string[] = [];
  for (const rawScope of scopes) {
    const scope = rawScope.trim();
    const retired = retiredScopeBase(scope);
    if (!retired) {
      result.push(scope);
      continue;
    }
    const suffix = scope.slice(retired.length);
    for (const replacement of (suffix ? replacements : bareReplacements)[retired]) {
      result.push(`${replacement}${suffix}`);
    }
  }
  return [...new Set(result)];
}

/**
 * What migrations 0200 and 0294 do to a stored grant list: retired names stay and gain their current replacements
 * (qualifiers preserved). Nothing is removed and nothing else is added, so an older release still finds its own
 * names after a rollback, and a second run changes nothing.
 */
export function withRetiredScopeReplacements(scopes: readonly string[]): string[] {
  return [...new Set([...scopes, ...replaceRetiredScopes(scopes)])];
}

function replaceDelegatedRetiredScopes(scopes: readonly string[]): string[] {
  return replaceRetiredScopesWith(
    scopes,
    DELEGATED_RETIRED_SCOPE_REPLACEMENTS,
    DELEGATED_BARE_RETIRED_SCOPE_REPLACEMENTS
  );
}

/**
 * withRetiredScopeReplacements for a delegated credential (an OAuth authorization code, access or refresh token):
 * the OAUTH_CONSENT_GATED_MERGES names, and the OAUTH_CONSENT_GATED_BARE_MERGES names without a qualifier, stay
 * without their targets, like migration 0294 leaves them there.
 */
export function withDelegatedRetiredScopeReplacements(scopes: readonly string[]): string[] {
  return [...new Set([...scopes, ...replaceDelegatedRetiredScopes(scopes)])];
}

/**
 * Grants migration 0200 gave holders of a scope whose capability moved out of it, so nobody lost access that used to
 * hide behind it. A release before v2.11 drops them again on a rollback, so the startup conversion after such a
 * rollback gives them again. Nothing else adds them. The 0200 Git repository additions (view → repo:read,
 * manage → repo:read and repo:write) are not given again: Git repository access is granted by its own names.
 */
export const MIGRATION_0200_KEPT_ADDITIONS: Readonly<Record<string, readonly string[]>> = {
  // CA key export and CA edits used to require pki:ca:create:root.
  'pki:ca:create:root': ['pki:ca:edit', 'pki:ca:export'],
  // Volume resize and adoption used to require the create scope (broad or on the volume's node).
  'docker:volumes:create': ['docker:volumes:edit'],
};

/**
 * The kept 0200 additions for one scope. An unqualified trigger adds unqualified scopes; a qualified trigger passes
 * its qualifier on only when it names a resource or a bare Docker node ID. Folder and `node/` destinations never
 * receive additions: a destination-only creation grant must not turn into access to the resources already there.
 */
export function migration0200Additions(scope: string): string[] {
  for (const [trigger, additions] of Object.entries(MIGRATION_0200_KEPT_ADDITIONS)) {
    if (scope === trigger) return [...additions];
    if (!scope.startsWith(`${trigger}:`)) continue;
    const qualifier = scope.slice(trigger.length + 1);
    if (!qualifier || qualifier.startsWith('folder/') || qualifier.startsWith('node/')) return [];
    return additions.map((addition) => `${addition}:${qualifier}`);
  }
  return [];
}

/** What migration 0200 did to a stored grant list, on today's names: the replacements plus the kept additions. */
export function withMigration0200Conversion(scopes: readonly string[]): string[] {
  const converted = withRetiredScopeReplacements(scopes);
  return [...new Set([...converted, ...replaceRetiredScopes(scopes).flatMap(migration0200Additions)])];
}

/** withMigration0200Conversion for a delegated credential: no OAUTH_CONSENT_GATED_MERGES targets. */
export function withDelegatedMigration0200Conversion(scopes: readonly string[]): string[] {
  const converted = withDelegatedRetiredScopeReplacements(scopes);
  const replaced = replaceDelegatedRetiredScopes(scopes);
  return [...new Set([...converted, ...replaced.flatMap(migration0200Additions)])];
}

/** Whether a scope is a name migration 0200 retired: only a release before v2.11 still writes one. */
export function isMigration0200RetiredScope(scope: string): boolean {
  const base = retiredScopeBase(scope.trim());
  return base !== null && Object.hasOwn(MIGRATION_0200_RETIRED_SCOPES, base);
}
