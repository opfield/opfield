import { describe, expect, it } from 'vitest';
import { hasScope, hasScopeBase } from './permissions.js';
import {
  ALL_SCOPES,
  canonicalizeInboundScopes,
  canonicalizeScopes,
  isApiTokenScope,
  isMigration0200RetiredScope,
  isValidBaseScope,
  isValidInboundScope,
  MANUAL_APPROVAL_SCOPE_SET,
  MIGRATION_0200_KEPT_ADDITIONS,
  MIGRATION_0200_RETIRED_SCOPES,
  MIGRATION_0294_MERGED_SCOPES,
  OAUTH_CONSENT_GATED_BARE_MERGES,
  OAUTH_CONSENT_GATED_MERGES,
  RETIRED_SCOPE_REPLACEMENTS,
  replaceRetiredScopes,
  retiredScopeBase,
  withDelegatedMigration0200Conversion,
  withDelegatedRetiredScopeReplacements,
  withMigration0200Conversion,
  withoutRetiredScopes,
  withRetiredScopeReplacements,
  withV213ScopeNames,
} from './scopes.js';
import { delegatedScopeIssue } from './scopes-schemas.js';

const FOLDER = 'folder/0b3d7f0e-1111-4c1a-9d2e-3f4a5b6c7d8e';
const NODE_ID = '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const RESOURCE_ID = '7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3928';

describe('retired scope aliases', () => {
  it('maps every retired name to current catalog scopes only', () => {
    const catalog = new Set<string>(ALL_SCOPES);
    for (const [retired, replacements] of Object.entries(RETIRED_SCOPE_REPLACEMENTS)) {
      expect(catalog.has(retired), retired).toBe(false);
      for (const replacement of replacements)
        expect(catalog.has(replacement), `${retired} -> ${replacement}`).toBe(true);
    }
  });

  it('never shadows a current scope with a retired prefix', () => {
    for (const retired of Object.keys(RETIRED_SCOPE_REPLACEMENTS)) {
      expect(
        ALL_SCOPES.filter((scope) => scope.startsWith(`${retired}:`)),
        retired
      ).toEqual([]);
    }
  });

  it('rewrites retired names on input, keeping qualifiers and dropping removed scopes', () => {
    expect(
      canonicalizeInboundScopes([
        'nodes:config:edit:node-1',
        'proxy:advanced:bypass:host-1',
        'proxy:raw:bypass:host-1',
        'proxy:raw:toggle',
        'ssl:cert:export:cert-1',
        'ssl:cert:revoke',
        'docker:containers:config:node-1/c1',
        `docker:containers:folders:manage`,
        `proxy:templates:edit:template-1`,
        'pki:ca:view:root',
        'integrations:gitlab:ci:edit',
        'integrations:github:system',
        'proxy:view',
      ])
    ).toEqual(
      [
        'docker:folders:manage',
        'integrations:git:repo:write',
        'integrations:git:use',
        'nodes:manage:node-1',
        'pki:ca:view',
        'proxy:templates:manage:template-1',
        'proxy:unrestricted:host-1',
        'proxy:view',
      ].sort()
    );
  });

  it('splits and merges the notification and logging scopes', () => {
    expect(canonicalizeInboundScopes(['notifications:view'])).toEqual([
      'notifications:alerts:view',
      'notifications:webhooks:view',
    ]);
    expect(
      canonicalizeInboundScopes(['notifications:alerts:create', 'notifications:alerts:delete', 'notifications:manage'])
    ).toEqual(['notifications:alerts:manage', 'notifications:webhooks:manage']);
    expect(canonicalizeInboundScopes(['notifications:deliveries:view'])).toEqual(['notifications:webhooks:view']);
    const logging = canonicalizeInboundScopes(['logs:manage']);
    expect(logging).toEqual(canonicalizeScopes(ALL_SCOPES.filter((scope) => scope.startsWith('logs:'))));
    expect(logging).toEqual(expect.arrayContaining(['logs:read', 'logs:tokens:manage', 'logs:schemas:edit']));
  });

  it('keeps folder qualifiers on renamed folder-scopable scopes', () => {
    expect(canonicalizeInboundScopes([`nodes:config:edit:${FOLDER}`])).toEqual([`nodes:manage:${FOLDER}`]);
    expect(canonicalizeInboundScopes([`proxy:raw:bypass:${FOLDER}`])).toEqual([`proxy:unrestricted:${FOLDER}`]);
  });

  it('accepts retired names as inbound input but not in the catalog', () => {
    expect(isValidInboundScope('nodes:config:edit')).toBe(true);
    expect(isValidInboundScope('ssl:cert:revoke:cert-1')).toBe(true);
    expect(isValidInboundScope('notifications:manage')).toBe(true);
    expect(isValidInboundScope('nodes:config:bogus')).toBe(false);
    expect(isValidBaseScope('nodes:config:edit')).toBe(false);
    expect(isValidBaseScope('notifications:manage')).toBe(false);
    expect(delegatedScopeIssue('nodes:config:edit:node-1')).toBeNull();
    // Retired names keep their folder qualifier when the new scope takes folders (nginx template folders).
    expect(delegatedScopeIssue(`proxy:templates:edit:${FOLDER}`)).toBeNull();
  });

  it('leaves unknown scopes for validation to reject', () => {
    expect(replaceRetiredScopes(['unknown:scope', ' proxy:view '])).toEqual(['unknown:scope', 'proxy:view']);
    expect(canonicalizeInboundScopes(['unknown:scope'])).toEqual([]);
  });

  it('maps GitLab project listing to connector view and keeps variable keys in repo:read', () => {
    // v2.11 mapped these to GitLab scopes; v2.14 merged those into the provider-neutral Git scopes.
    expect(MIGRATION_0200_RETIRED_SCOPES['integrations:gitlab:projects:view']).toEqual(['integrations:gitlab:view']);
    expect(canonicalizeInboundScopes(['integrations:gitlab:projects:view'])).toEqual(['integrations:git:view']);
    expect(canonicalizeInboundScopes(['integrations:gitlab:variables:view'])).toEqual(['integrations:git:repo:read']);
  });

  it('resolves every v2.11 name whose target merged again in v2.14 to the final name', () => {
    const merged = new Set(Object.keys(MIGRATION_0294_MERGED_SCOPES));
    let chains = 0;
    for (const [retired, targets] of Object.entries(MIGRATION_0200_RETIRED_SCOPES)) {
      if (!targets.some((target) => merged.has(target))) continue;
      chains += 1;
      const expected = [
        ...new Set(targets.flatMap((target) => (merged.has(target) ? MIGRATION_0294_MERGED_SCOPES[target] : [target]))),
      ];
      expect(RETIRED_SCOPE_REPLACEMENTS[retired], retired).toEqual(expected);
      expect(canonicalizeInboundScopes([`${retired}:${RESOURCE_ID}`]), retired).toEqual(
        canonicalizeScopes(expected.map((target) => `${target}:${RESOURCE_ID}`))
      );
    }
    expect(chains).toBeGreaterThan(0);
    expect(RETIRED_SCOPE_REPLACEMENTS['integrations:github:system']).toEqual(['integrations:git:use']);
    expect(RETIRED_SCOPE_REPLACEMENTS['integrations:gitlab:ci:edit']).toEqual(['integrations:git:repo:write']);
  });

  it('no longer adds the v2.11 companion grants to grants this release converts', () => {
    const stored = [
      'pki:ca:create:root',
      'integrations:git:view',
      'integrations:git:manage:c1',
      'docker:volumes:create:node-1',
    ];
    expect(withRetiredScopeReplacements(stored)).toEqual(stored);
  });

  it('gives OAuth credentials no merged target that needs consent the old name did not', () => {
    const merged = OAUTH_CONSENT_GATED_MERGES.map((name) => [name, MIGRATION_0294_MERGED_SCOPES[name]] as const);
    expect(merged.map(([, targets]) => targets.length)).toEqual(OAUTH_CONSENT_GATED_MERGES.map(() => 1));
    for (const [name, [target]] of merged) {
      expect(MANUAL_APPROVAL_SCOPE_SET.has(target!), target).toBe(true);
      expect(MANUAL_APPROVAL_SCOPE_SET.has(name), name).toBe(false);
    }
    const stored = [
      'nodes:rename',
      `nodes:lock:${NODE_ID}`,
      `admin:users:folders:manage:${FOLDER}`,
      'logs:tokens:delete',
      'domains:folders:manage',
      'integrations:gitlab:repo:read',
    ];
    // Users, groups and API tokens gain every target.
    expect(withRetiredScopeReplacements(stored)).toEqual([
      ...stored,
      'nodes:manage',
      `nodes:manage:${NODE_ID}`,
      `admin:users:${FOLDER}`,
      'logs:tokens:manage',
      'domains:edit',
      'integrations:git:repo:read',
    ]);
    // OAuth credentials keep the gated names, which grant nothing, and gain only the other targets.
    const delegated = withDelegatedRetiredScopeReplacements(stored);
    expect(delegated).toEqual([...stored, 'domains:edit', 'integrations:git:repo:read']);
    expect(hasScope(canonicalizeScopes(delegated), 'nodes:manage')).toBe(false);
    expect(hasScope(canonicalizeScopes(delegated), 'logs:tokens:manage')).toBe(false);
    // After a rollback before v2.11 as well.
    expect(withDelegatedMigration0200Conversion(stored)).toEqual(delegated);
  });

  it('gives OAuth credentials the Git manage target only for a grant with a qualifier', () => {
    expect(OAUTH_CONSENT_GATED_BARE_MERGES.map((name) => MIGRATION_0294_MERGED_SCOPES[name])).toEqual([
      ['integrations:git:manage'],
      ['integrations:git:manage'],
    ]);
    const stored = [
      'integrations:gitlab:manage',
      'integrations:github:manage',
      'integrations:gitlab:manage:c1/group/7',
      'integrations:github:manage:c2/owner/9',
      'integrations:github:manage:c2/repo/1011',
      'integrations:gitlab:manage:c1',
      // A v2.10 name that became integrations:gitlab:manage stops there too.
      'integrations:gitlab:sync',
      'integrations:gitlab:sync:c1/project/42',
    ];
    const delegated = withDelegatedRetiredScopeReplacements(stored);
    expect(delegated).toEqual([
      ...stored,
      'integrations:git:manage:c1/group/7',
      'integrations:git:manage:c2/owner/9',
      'integrations:git:manage:c2/repo/1011',
      'integrations:git:manage:c1',
      'integrations:git:manage:c1/project/42',
    ]);
    expect(withDelegatedMigration0200Conversion(stored)).toEqual(delegated);
    // Users, groups and API tokens gain the unqualified target as before.
    expect(withRetiredScopeReplacements(stored)).toContain('integrations:git:manage');
  });

  it('gives the non-Git 0200 additions again after a rollback before v2.11, never the Git ones', () => {
    expect(
      withMigration0200Conversion([
        'pki:ca:create:root',
        'docker:volumes:create:node-1',
        `docker:volumes:create:folder/${FOLDER}`,
        'integrations:github:view',
        'integrations:github:manage:c1',
        'integrations:git:manage',
      ]).sort()
    ).toEqual(
      [
        'docker:volumes:create:node-1',
        `docker:volumes:create:folder/${FOLDER}`,
        'docker:volumes:edit:node-1',
        'integrations:git:manage',
        'integrations:git:manage:c1',
        'integrations:git:view',
        'integrations:github:manage:c1',
        'integrations:github:view',
        'pki:ca:create:root',
        'pki:ca:edit',
        'pki:ca:export',
      ].sort()
    );
    expect(
      Object.values(MIGRATION_0200_KEPT_ADDITIONS)
        .flat()
        .some((scope) => scope.startsWith('integrations:'))
    ).toBe(false);
    expect(isMigration0200RetiredScope('notifications:manage')).toBe(true);
    expect(isMigration0200RetiredScope('nodes:lock')).toBe(false);
  });

  it('stores the v2.13 names next to the scopes a grant saved on v2.14 holds', () => {
    const saved = [
      'admin:users',
      'admin:users:impersonate',
      `domains:edit:folder/${FOLDER}`,
      'integrations:git:view:c1',
    ];
    const stored = withV213ScopeNames(saved);
    expect(stored).toEqual(
      expect.arrayContaining([
        ...saved,
        'admin:users:folders:manage',
        `domains:folders:manage:folder/${FOLDER}`,
        `domains:delete:folder/${FOLDER}`,
        'integrations:gitlab:view:c1',
        'integrations:github:view:c1',
      ])
    );
    // admin:users:impersonate is its own scope, not admin:users with a qualifier.
    expect(stored.filter((scope) => scope.includes('impersonate'))).toEqual(['admin:users:impersonate']);
    // This release reads the same grants from it, and shows none of the added names.
    expect(canonicalizeScopes(stored)).toEqual(canonicalizeScopes(saved));
    expect(withoutRetiredScopes(stored).sort()).toEqual([...saved].sort());
    // The GitLab sandbox clone gets no Git name back.
    expect(withV213ScopeNames(['integrations:gitlab:sandbox:clone'])).toEqual(['integrations:gitlab:sandbox:clone']);
  });

  it('reads admin:users:folders:manage as the retired name, never as admin:users with a qualifier', () => {
    expect(retiredScopeBase('admin:users:folders:manage')).toBe('admin:users:folders:manage');
    expect(retiredScopeBase(`admin:users:folders:manage:${FOLDER}`)).toBe('admin:users:folders:manage');
    expect(retiredScopeBase(`admin:users:${FOLDER}`)).toBeNull();
    expect(canonicalizeInboundScopes(['admin:users:folders:manage'])).toEqual(['admin:users']);
    expect(canonicalizeInboundScopes([`admin:users:folders:manage:${FOLDER}`])).toEqual([`admin:users:${FOLDER}`]);
    expect(canonicalizeInboundScopes([`admin:groups:folders:manage:${FOLDER}`])).toEqual([`admin:groups:${FOLDER}`]);
    expect(isValidBaseScope('admin:users:folders:manage')).toBe(false);
    // A stored retired name grants nothing by itself; the migration stored admin:users next to it.
    expect(hasScope(['admin:users:folders:manage'], 'admin:users')).toBe(false);
    expect(hasScope([`admin:users:folders:manage:${FOLDER}`], `admin:users:${FOLDER}`)).toBe(false);
    expect(canonicalizeScopes(['admin:users:folders:manage', `admin:users:folders:manage:${FOLDER}`])).toEqual([]);
  });

  it('keeps the GitLab sandbox clone scope and its qualifiers out of the Git merge', () => {
    for (const scope of [
      'integrations:gitlab:sandbox:clone',
      'integrations:gitlab:sandbox:clone:c1',
      'integrations:gitlab:sandbox:clone:c1/group/12',
      'integrations:gitlab:sandbox:clone:c1/project/7',
    ]) {
      expect(retiredScopeBase(scope), scope).toBeNull();
      expect(replaceRetiredScopes([scope]), scope).toEqual([scope]);
      expect(canonicalizeInboundScopes([scope]), scope).toEqual([scope]);
      expect(withRetiredScopeReplacements([scope]), scope).toEqual([scope]);
      expect(hasScope([scope], scope.replace('integrations:gitlab:sandbox:clone', 'integrations:git:use'))).toBe(false);
    }
    expect(isValidBaseScope('integrations:gitlab:sandbox:clone')).toBe(true);
    expect(
      Object.keys(RETIRED_SCOPE_REPLACEMENTS).filter((scope) => scope.startsWith('integrations:gitlab:sandbox'))
    ).toEqual([]);
  });

  it('does not alias inside permission checks', () => {
    expect(hasScope(['notifications:manage'], 'notifications:alerts:manage')).toBe(false);
    expect(hasScope(['docker:containers:folders:manage'], 'docker:folders:manage')).toBe(false);
  });

  it('never grants through retired names that read like qualified current scopes', () => {
    const stored = [
      'pki:ca:view:root',
      'pki:ca:view:intermediate',
      'proxy:advanced:bypass',
      'proxy:advanced:bypass:h1',
    ];
    for (const scope of stored) {
      expect(isValidBaseScope(scope), scope).toBe(false);
      expect(isApiTokenScope(scope), scope).toBe(false);
    }
    expect(canonicalizeScopes(stored)).toEqual([]);
    expect(hasScopeBase(canonicalizeScopes(stored), 'proxy:advanced')).toBe(false);
    expect(withoutRetiredScopes([...stored, 'pki:ca:view:ca-1', 'proxy:advanced:h1'])).toEqual([
      'pki:ca:view:ca-1',
      'proxy:advanced:h1',
    ]);
  });

  it('adds replacements next to the retired names stored grants keep for older releases', () => {
    const legacy = [
      'notifications:manage',
      'proxy:raw:bypass:h1',
      'integrations:github:sync',
      'pki:ca:create:root',
      'nodes:rename:n1',
      'integrations:gitlab:use:c1/project/7',
    ];
    const converted = withRetiredScopeReplacements(legacy);
    // Older releases (v2.10 and v2.13) still find every name they wrote.
    expect(converted).toEqual([
      ...legacy,
      'notifications:alerts:manage',
      'notifications:webhooks:manage',
      'proxy:unrestricted:h1',
      'integrations:git:manage',
      'nodes:manage:n1',
      'integrations:git:use:c1/project/7',
    ]);
    expect(withRetiredScopeReplacements(converted)).toEqual(converted);
  });
});

describe('delegated scope targets', () => {
  it('accepts every documented target form on bases that support it', () => {
    for (const scope of [
      'proxy:view',
      'proxy:view:host-1',
      `proxy:view:${FOLDER}`,
      'proxy:view:node/node-1',
      `docker:containers:create:${FOLDER}`,
      'docker:containers:create:node/node-1',
      `docker:containers:create:${NODE_ID}`,
      `docker:containers:manage:${NODE_ID}/${RESOURCE_ID}`,
      `docker:availability:manage:${NODE_ID}/${RESOURCE_ID}`,
      `docker:volumes:view:${NODE_ID}/postgres-data`,
      `docker:availability:manage:${FOLDER}`,
      'hosting:snapshots:view:node/node-1',
      'hosting:resources:manage:account/account-1',
      'docker:registries:internal:push:group/project/app',
      'pki:cert:issue:ca-1',
      `admin:users:${FOLDER}`,
    ]) {
      expect(delegatedScopeIssue(scope), scope).toBeNull();
    }
  });

  it('rejects Docker targets that name the node or the resource instead of its ID', () => {
    expect(delegatedScopeIssue(`docker:containers:view:${NODE_ID}/web`)).toContain('by its ID');
    expect(delegatedScopeIssue('docker:containers:view:node-1')).toContain('node ID');
    expect(delegatedScopeIssue('docker:compose:view:node-1/shop')).toContain('node ID');
  });

  it('rejects targets a base cannot resolve', () => {
    expect(delegatedScopeIssue('pki:cert:issue:folder/0b3d7f0e-1111-4c1a-9d2e-3f4a5b6c7d8e')).toContain('folder');
    expect(delegatedScopeIssue('pages:settings:view:x')).toContain('cannot be restricted to a resource');
    expect(delegatedScopeIssue('hosting:resources:create:node/node-1')).toContain('node');
    expect(delegatedScopeIssue('admin:users:node/node-1')).toContain('node');
    expect(delegatedScopeIssue('proxy:view:account/a1')).toContain('hosting');
    expect(delegatedScopeIssue('databases:view:a/b')).toContain('nested');
    expect(delegatedScopeIssue('Proxy:view')).toBe('Invalid scope format');
    expect(delegatedScopeIssue('proxy:view:host 1')).toBe('Invalid scope format');
    expect(delegatedScopeIssue('bogus:scope')).toBe('Scope is not recognized');
  });
});
