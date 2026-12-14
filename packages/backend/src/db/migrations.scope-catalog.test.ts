import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEGACY_INSTALL_DIR_NAME } from '@/lib/legacy-compat.js';
import {
  MIGRATION_0200_RETIRED_SCOPES,
  MIGRATION_0294_MERGED_SCOPES,
  OAUTH_CONSENT_GATED_BARE_MERGES,
  OAUTH_CONSENT_GATED_MERGES,
  withDelegatedRetiredScopeReplacements,
  withRetiredScopeReplacements,
} from '@/lib/scopes-aliases.js';

const MIGRATION_TAG = '0200_scope_catalog_cleanup';
const MERGE_TAG = '0294_scope_catalog_merge';

function readMigration(tag = MIGRATION_TAG): string {
  return readFileSync(join(process.cwd(), `src/db/migrations/${tag}.sql`), 'utf8');
}

/**
 * The companion grants migration 0200 added next to its renames, as it was written. v2.14 no longer adds them to new
 * tokens or grants; the migration keeps them for databases that still run it.
 */
const MIGRATION_0200_ADDITIONS: Record<string, string[]> = {
  'pki:ca:create:root': ['pki:ca:edit', 'pki:ca:export'],
  'integrations:github:view': ['integrations:github:repo:read'],
  'integrations:github:manage': ['integrations:github:repo:read', 'integrations:github:repo:write'],
  'integrations:git:view': ['integrations:git:repo:read'],
  'integrations:git:manage': ['integrations:git:repo:read', 'integrations:git:repo:write'],
  'docker:volumes:create': ['docker:volumes:edit'],
};

function journalEntry(tag: string) {
  const journal = JSON.parse(readFileSync(join(process.cwd(), 'src/db/migrations/meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; when: number; tag: string }>;
  };
  return { entries: journal.entries, entry: journal.entries.find((entry) => entry.tag === tag) };
}

// Grants keep their retired names for a rollback to a release before v2.11; required-scope lists are replaced.
const SCOPE_COLUMNS: Array<[table: string, column: string, keepRetired: boolean]> = [
  ['permission_groups', 'scopes', true],
  ['users', 'additional_scopes', true],
  ['api_tokens', 'scopes', true],
  ['oauth_authorization_codes', 'requested_scopes', true],
  ['oauth_authorization_codes', 'scopes', true],
  ['oauth_refresh_tokens', 'scopes', true],
  ['oauth_access_tokens', 'scopes', true],
  ['ai_run_tool_calls', 'required_scopes', false],
  ['sandbox_jobs', 'required_scopes', false],
];

describe('0200 scope catalog cleanup migration', () => {
  it('is journaled at its reserved position', () => {
    const journal = JSON.parse(readFileSync(join(process.cwd(), 'src/db/migrations/meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string }>;
    };
    expect(journal.entries.find((entry) => entry.tag === MIGRATION_TAG)).toMatchObject({
      idx: 200,
      when: 1790400000000,
    });
  });

  it('rewrites retired names exactly like inbound canonicalization', () => {
    const migration = readMigration();
    for (const [retired, replacements] of Object.entries(MIGRATION_0200_RETIRED_SCOPES)) {
      if (replacements.length === 0) {
        expect(migration, retired).toMatch(new RegExp(`\\('${retired}', NULL(::text)?\\)`));
        continue;
      }
      for (const replacement of replacements) {
        expect(migration, `${retired} -> ${replacement}`).toContain(`('${retired}', '${replacement}')`);
      }
    }
    const rows = [...migration.matchAll(/^\s+\('([^']+)', (?:'([^']+)'|NULL(?:::text)?)\)/gm)];
    const retiredRows = rows.filter(([, from]) => from in MIGRATION_0200_RETIRED_SCOPES);
    const expectedRetiredRows = Object.values(MIGRATION_0200_RETIRED_SCOPES).reduce(
      (count, replacements) => count + Math.max(replacements.length, 1),
      0
    );
    expect(retiredRows).toHaveLength(expectedRetiredRows);
  });

  it('keeps effective access for scopes whose capabilities moved', () => {
    const migration = readMigration();
    for (const [trigger, additions] of Object.entries(MIGRATION_0200_ADDITIONS)) {
      for (const addition of additions) {
        expect(migration, `${trigger} + ${addition}`).toContain(`('${trigger}', '${addition}')`);
      }
    }
    // Additions are computed from the renamed set (so an old name such as github:sync gets the same
    // additions as manage), keep the trigger's qualifier, and never duplicate a scope the row already
    // holds, so a second run changes nothing.
    expect(migration).toContain(
      'additions.new_scope || substr(renamed.scope, length(additions.trigger_scope) + 1) AS scope'
    );
    expect(migration).toContain(
      "left(renamed.scope, length(additions.trigger_scope) + 1) = additions.trigger_scope || ':'"
    );
    // Folder and node destinations never receive additions.
    expect(migration).toContain("left(substr(renamed.scope, length(additions.trigger_scope) + 2), 7) <> 'folder/'");
    expect(migration).toContain("left(substr(renamed.scope, length(additions.trigger_scope) + 2), 5) <> 'node/'");
    expect(migration).toContain(
      'WHERE NOT EXISTS (SELECT 1 FROM renamed AS existing WHERE existing.scope = added.scope)'
    );
  });

  it('preserves resource, folder, and node qualifiers and matches whole scope segments', () => {
    const migration = readMigration();
    expect(migration).toContain("left(entries.scope, length(candidate.old_scope) + 1) = candidate.old_scope || ':'");
    expect(migration).toContain('retired.new_scope || substr(matched.scope, length(matched.old_scope) + 1)');
    expect(migration).toContain('ORDER BY length(candidate.old_scope) DESC');
    expect(migration).not.toMatch(/LIKE/);
  });

  it('rewrites every stored scope column idempotently and removes its helper', () => {
    const migration = readMigration();
    for (const [table, column, keepRetired] of SCOPE_COLUMNS) {
      expect(migration, `${table}.${column}`).toContain(`UPDATE "${table}"`);
      expect(migration, `${table}.${column}`).toContain(
        `"${column}" IS DISTINCT FROM ${LEGACY_INSTALL_DIR_NAME}_scope_catalog_cleanup_0200("${column}", ${keepRetired})`
      );
    }
    expect(migration).toContain('WHERE matched.old_scope IS NULL OR keep_retired');
    // Finished tool calls are history: only calls that can still run are rewritten.
    expect(migration).toContain(`WHERE "status" IN ('created', 'pending_approval', 'approved', 'running')`);
    expect(migration).toContain(`DROP FUNCTION ${LEGACY_INSTALL_DIR_NAME}_scope_catalog_cleanup_0200(jsonb, boolean);`);
    expect(migration).not.toMatch(/DELETE FROM|DROP TABLE|ALTER TABLE/i);
  });
});

describe('0294 scope catalog merge migration', () => {
  it('is journaled right after 0293', () => {
    const { entries, entry } = journalEntry(MERGE_TAG);
    expect(entry).toMatchObject({ idx: 294 });
    const previous = entries.find((candidate) => candidate.idx === 293);
    expect(previous?.tag).toBe('0293_availability_lease_signer_alerts');
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const snapshot = JSON.parse(
      readFileSync(join(process.cwd(), 'src/db/migrations/meta/0294_snapshot.json'), 'utf8')
    ) as { id: string; prevId: string };
    const previousSnapshot = JSON.parse(
      readFileSync(join(process.cwd(), 'src/db/migrations/meta/0293_snapshot.json'), 'utf8')
    ) as { id: string };
    expect(snapshot.prevId).toBe(previousSnapshot.id);
  });

  it('rewrites exactly the merged names of MIGRATION_0294_MERGED_SCOPES', () => {
    const migration = readMigration(MERGE_TAG);
    const rows: Array<[string, string | null]> = [
      ...migration.matchAll(/^\s+\('([^']+)', (?:'([^']+)'(?:::text)?|NULL)\)/gm),
    ].map(([, from, to]) => [from!, to ?? null]);
    const expected = Object.entries(MIGRATION_0294_MERGED_SCOPES).flatMap(
      ([from, targets]): Array<[string, string | null]> =>
        targets.length === 0 ? [[from, null]] : targets.map((to): [string, string | null] => [from, to])
    );
    expect(rows).toEqual(expected);
    // The sandbox clone is not part of the Git merge.
    expect(migration).not.toContain("('integrations:gitlab:sandbox:clone'");
  });

  it('keeps the merged names on grants and rewrites only pending required-scope lists', () => {
    const migration = readMigration(MERGE_TAG);
    for (const [table, column, keepRetired] of SCOPE_COLUMNS) {
      const delegated = table.startsWith('oauth_');
      expect(migration, `${table}.${column}`).toContain(`UPDATE "${table}"`);
      expect(migration, `${table}.${column}`).toContain(
        `"${column}" IS DISTINCT FROM opfield_scope_catalog_merge_0294("${column}", ${keepRetired}, ${delegated})`
      );
    }
    expect(migration).toContain('WHERE matched.old_scope IS NULL OR keep_retired');
    expect(migration).toContain("left(entries.scope, length(candidate.old_scope) + 1) = candidate.old_scope || ':'");
    expect(migration).toContain('retired.new_scope || substr(matched.scope, length(matched.old_scope) + 1)');
    expect(migration).toContain('ORDER BY length(candidate.old_scope) DESC');
    expect(migration).toContain(`WHERE "status" IN ('created', 'pending_approval', 'approved', 'running')`);
    expect(migration).toContain('DROP FUNCTION opfield_scope_catalog_merge_0294(jsonb, boolean, boolean);');
    expect(migration).not.toMatch(/LIKE|DELETE FROM|DROP TABLE|ALTER TABLE/i);
    // No companion grants: the only additions are the replacements themselves.
    expect(migration).not.toContain('additions');
  });

  it('gives OAuth credentials no target that needs consent the merged name did not', () => {
    const migration = readMigration(MERGE_TAG);
    const gated = migration.slice(
      migration.indexOf('consent_gated(old_scope) AS ('),
      migration.indexOf('entries AS (')
    );
    expect([...gated.matchAll(/\('([^']+)'\)/g)].map(([, name]) => name)).toEqual([...OAUTH_CONSENT_GATED_MERGES]);
    expect(migration).toContain(
      'AND NOT (delegated AND matched.old_scope IN (SELECT consent_gated.old_scope FROM consent_gated))'
    );
    const bare = migration.slice(
      migration.indexOf('consent_gated_bare(old_scope) AS ('),
      migration.indexOf('consent_gated(old_scope) AS (')
    );
    expect([...bare.matchAll(/\('([^']+)'\)/g)].map(([, name]) => name)).toEqual([...OAUTH_CONSENT_GATED_BARE_MERGES]);
    // Only the unqualified grant: matched.scope, not matched.old_scope.
    expect(migration).toContain(
      'AND NOT (delegated AND matched.scope IN (SELECT consent_gated_bare.old_scope FROM consent_gated_bare))'
    );
  });

  it('matches the TypeScript conversion used at startup', () => {
    const stored = ['nodes:rename:n1', 'integrations:gitlab:use:c1/project/7', 'docker:tasks', 'proxy:view'];
    expect(withRetiredScopeReplacements(stored)).toEqual([
      ...stored,
      'nodes:manage:n1',
      'integrations:git:use:c1/project/7',
    ]);
    // OAuth credentials (delegated: true in the migration) keep the gated name without its target.
    expect(withDelegatedRetiredScopeReplacements(stored)).toEqual([...stored, 'integrations:git:use:c1/project/7']);
    const git = ['integrations:gitlab:manage', 'integrations:github:manage:c2/repo/5'];
    expect(withDelegatedRetiredScopeReplacements(git)).toEqual([...git, 'integrations:git:manage:c2/repo/5']);
  });
});
