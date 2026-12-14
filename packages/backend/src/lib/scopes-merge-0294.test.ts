import { describe, expect, it } from 'vitest';
import { hasScope, hasScopeBase } from './permissions.js';
import {
  ALL_SCOPES,
  canonicalizeInboundScopes,
  isValidBaseScope,
  MANUAL_APPROVAL_SCOPE_SET,
  MIGRATION_0294_MERGED_SCOPES,
  withRetiredScopeReplacements,
} from './scopes.js';
import { delegatedScopeIssue } from './scopes-schemas.js';

const FOLDER = 'folder/0b3d7f0e-1111-4c1a-9d2e-3f4a5b6c7d8e';
const RESOURCE = '7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3928';

/** The v2.14 merge as agreed: every retired name and the only scopes its holders receive. */
const EXPECTED_MERGES: Record<string, string[]> = {
  'storage:credentials:use': ['storage:objects:write'],
  'nodes:backups:execute': [],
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
  'pki:templates:delete': ['pki:templates:edit'],
  'domains:delete': ['domains:edit'],
  'acl:delete': ['acl:edit'],
  'docker:networks:delete': ['docker:networks:edit'],
  'docker:registries:delete': ['docker:registries:edit'],
  'logs:environments:delete': ['logs:environments:edit'],
  'logs:schemas:delete': ['logs:schemas:edit'],
  'pki:cert:deploy': ['pki:cert:view'],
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
  'docker:tasks': [],
  'docker:tasks:manage': [],
  'logs:tokens:view': ['logs:environments:view'],
  'logs:tokens:create': ['logs:tokens:manage'],
  'logs:tokens:delete': ['logs:tokens:manage'],
  'status-page:incidents:create': ['status-page:incidents:manage'],
  'status-page:incidents:update': ['status-page:incidents:manage'],
  'status-page:incidents:resolve': ['status-page:incidents:manage'],
  'status-page:incidents:delete': ['status-page:incidents:manage'],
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

/** The names v2.14 added to the catalog. */
const NEW_SCOPES = [
  'hosting:resources:manage',
  'hosting:snapshots:manage',
  'housekeeping:manage',
  'logs:tokens:manage',
  'status-page:incidents:manage',
];

describe('scope catalog merge (migration 0294)', () => {
  it('asks for manual OAuth approval of the merged scopes that took over sensitive actions', () => {
    for (const scope of [
      'pages:edit',
      'proxy:advanced',
      'docker:containers:manage',
      'logs:tokens:manage',
      'integrations:git:repo:read',
    ]) {
      expect(MANUAL_APPROVAL_SCOPE_SET.has(scope), scope).toBe(true);
    }
  });

  it('has the agreed catalog size, merges and new names', () => {
    expect(ALL_SCOPES).toHaveLength(183);
    expect(MIGRATION_0294_MERGED_SCOPES).toEqual(EXPECTED_MERGES);
    for (const scope of NEW_SCOPES) expect(isValidBaseScope(scope), scope).toBe(true);
    for (const scope of [
      'docker:containers:webhooks',
      'audit:siem:view',
      'admin:details:certificates',
      'pages:settings:view',
      'integrations:gitlab:sandbox:clone',
      'pki:cert:folders:manage',
    ]) {
      expect(isValidBaseScope(scope), scope).toBe(true);
    }
  });

  describe.each(Object.entries(EXPECTED_MERGES))('%s', (retired, targets) => {
    it('leaves the catalog and grants nothing by itself', () => {
      expect(isValidBaseScope(retired)).toBe(false);
      for (const scope of ALL_SCOPES) {
        expect(hasScope([retired], scope), scope).toBe(false);
        expect(hasScope([`${retired}:${RESOURCE}`], `${scope}:${RESOURCE}`), scope).toBe(false);
      }
    });

    it('gives stored grants its replacements only, keeping the qualifier and the old name', () => {
      expect(withRetiredScopeReplacements([retired])).toEqual([retired, ...targets]);
      expect(withRetiredScopeReplacements([`${retired}:${RESOURCE}`])).toEqual([
        `${retired}:${RESOURCE}`,
        ...targets.map((target) => `${target}:${RESOURCE}`),
      ]);
      expect(canonicalizeInboundScopes([retired])).toEqual([...targets].sort());
    });

    // Snapshot folders were qualified by their VM, like snapshot management.
    if (retired.endsWith(':folders:manage') && retired !== 'hosting:snapshots:folders:manage') {
      it('keeps a folder grant valid on the edit scope', () => {
        const rewritten = canonicalizeInboundScopes([`${retired}:${FOLDER}`]);
        expect(rewritten).toEqual(targets.map((target) => `${target}:${FOLDER}`));
        for (const scope of rewritten) expect(delegatedScopeIssue(scope), scope).toBeNull();
        for (const target of targets) expect(hasScopeBase(rewritten, target)).toBe(true);
      });
    }
    if (retired === 'hosting:snapshots:folders:manage') {
      it('keeps the VM qualifier', () => {
        const rewritten = canonicalizeInboundScopes(['hosting:snapshots:folders:manage:node/node-1']);
        expect(rewritten).toEqual(['hosting:snapshots:manage:node/node-1']);
        expect(delegatedScopeIssue(rewritten[0])).toBeNull();
      });
    }
  });
});
