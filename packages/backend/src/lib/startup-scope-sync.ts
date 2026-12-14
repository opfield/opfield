import { and, eq, inArray } from 'drizzle-orm';
import type { DrizzleClient } from '@/db/client.js';
import { aiRunToolCalls, permissionGroups, sandboxJobs } from '@/db/schema/index.js';
import { INGRESS_GROUP_SCOPE_SOURCES, withIngressGroupScopes } from './ingress-group-scope-mirror.js';
import { logger } from './logger.js';
import { hasScope } from './permissions.js';
import { rewritePersistedScopesNaming } from './persisted-scopes.js';
import {
  canonicalizeScopes,
  getBootstrapBuiltinGroups,
  isMigration0200RetiredScope,
  isRetiredScope,
  isValidInboundScope,
  MIGRATION_0200_KEPT_ADDITIONS,
  RETIRED_SCOPE_REPLACEMENTS,
  replaceRetiredScopes,
  withDelegatedMigration0200Conversion,
  withDelegatedRetiredScopeReplacements,
  withMigration0200Conversion,
  withRetiredScopeReplacements,
} from './scopes.js';

/**
 * A conversion that adds a replacement only where the list does not already cover it: a name a current scope already
 * stored in the list implies (with the same or a wider qualifier) is left out. Replacements are not judged by each
 * other, so the conversion gives what the first upgrade gave. A release that writes an implied name back after a
 * rollback (v2.13 adds nodes:firewall:view next to nodes:firewall:manage) then leaves no explicit duplicate
 * (nodes:details next to nodes:manage). Nothing is removed, and a narrower grant never covers a wider one.
 */
export function withoutCoveredAdditions(
  convert: (scopes: readonly string[]) => string[]
): (scopes: readonly string[]) => string[] {
  return (scopes) => {
    const stored = new Set(scopes);
    const current = canonicalizeScopes(scopes);
    return convert(scopes).filter((scope) => stored.has(scope) || !hasScope(current, scope));
  };
}

// Given to the built-in admin groups together with migration 0228; a release before it rewrites them without it.
const INGRESS_GROUP_MANAGE_SCOPE = 'ingress:groups:manage';

/**
 * Upsert the built-in groups (creates on fresh install, syncs scopes on upgrade) and sanitize every group's scopes.
 *
 * Retired scope names an older release can read stay in custom groups: an updater that rolls back to a release
 * before v2.11 or before v2.14 does not restore the database, and that release drops every scope it does not know
 * from custom groups and rewrites the built-in groups with its own catalog on each start. A built-in group holding a
 * retired name therefore means such a release (or migration 0200 or 0294 itself) wrote the grants since this release
 * last started, and every stored grant is converted again the way migrations 0200 and 0294 did, restoring what the
 * rollback stripped.
 * Everything runs in one transaction, so that signal is never lost before the conversion committed.
 */
export async function syncPermissionGroupsAtStartup(
  db: DrizzleClient,
  deploymentMode: 'standard' | 'demo'
): Promise<void> {
  const builtinGroups = getBootstrapBuiltinGroups(deploymentMode);
  await db.transaction(async (tx) => {
    const storedBuiltins = await tx
      .select({ name: permissionGroups.name, scopes: permissionGroups.scopes })
      .from(permissionGroups)
      .where(
        and(
          eq(permissionGroups.isBuiltin, true),
          inArray(
            permissionGroups.name,
            builtinGroups.map((group) => group.name)
          )
        )
      )
      .for('update');
    const writtenByOlderRelease = storedBuiltins.some(
      (group) => Array.isArray(group.scopes) && group.scopes.some((scope) => isRetiredScope(scope))
    );
    // Only a release before v2.11 writes a name 0200 retired; it also dropped the grants 0200 added next to them.
    const writtenBeforeV211 = storedBuiltins.some(
      (group) => Array.isArray(group.scopes) && group.scopes.some((scope) => isMigration0200RetiredScope(scope))
    );
    // A stored built-in group without the ingress group scopes this release gives it was written by a release before
    // them. After a rollback to such a release, which drops unknown scopes from custom groups, node grants are
    // mirrored again the way migration 0228 did (on the first start after 0228 this changes nothing). Only the scope
    // the built-in groups got with 0228 tells: the operator group got ingress:groups:view later, and its first start
    // with it must not mirror node grants again over what admins changed since.
    const writtenWithout = (scope: string) =>
      storedBuiltins.some((stored) => {
        const scopes = Array.isArray(stored.scopes) ? stored.scopes : [];
        const current = builtinGroups.find((group) => group.name === stored.name)?.scopes ?? [];
        return current.includes(scope) && !scopes.includes(scope);
      });
    const missingIngressGroupScopes = writtenWithout(INGRESS_GROUP_MANAGE_SCOPE);

    // Before the built-in groups are rewritten, so they end up exactly this release's set.
    if (writtenByOlderRelease) {
      const changes = await rewritePersistedScopesNaming(
        tx,
        writtenBeforeV211
          ? [...Object.keys(RETIRED_SCOPE_REPLACEMENTS), ...Object.keys(MIGRATION_0200_KEPT_ADDITIONS)]
          : Object.keys(RETIRED_SCOPE_REPLACEMENTS),
        withoutCoveredAdditions(writtenBeforeV211 ? withMigration0200Conversion : withRetiredScopeReplacements),
        withoutCoveredAdditions(
          writtenBeforeV211 ? withDelegatedMigration0200Conversion : withDelegatedRetiredScopeReplacements
        )
      );
      const work = await rewritePendingRequiredScopes(tx);
      logger.info('Converted permissions written by an older release', {
        users: changes.userIds.length,
        groups: changes.groupIds.length,
        toolCalls: work.toolCalls,
        sandboxJobs: work.sandboxJobs,
      });
    }

    if (missingIngressGroupScopes) {
      const changes = await rewritePersistedScopesNaming(
        tx,
        Object.keys(INGRESS_GROUP_SCOPE_SOURCES),
        withIngressGroupScopes
      );
      logger.info('Granted ingress group permissions to node permission holders', {
        users: changes.userIds.length,
        groups: changes.groupIds.length,
      });
    }

    for (const bg of builtinGroups) {
      await tx
        .insert(permissionGroups)
        .values({
          name: bg.name,
          description: bg.description,
          isBuiltin: true,
          scopes: [...bg.scopes],
        })
        .onConflictDoUpdate({
          target: permissionGroups.name,
          set: { scopes: [...bg.scopes], description: bg.description, isBuiltin: true },
        });
    }

    const groups = await tx.select().from(permissionGroups).orderBy(permissionGroups.id).for('update');
    for (const group of groups) {
      const originalScopes = Array.isArray(group.scopes) ? group.scopes : [];
      const canonicalScopes = sanitizeGroupScopes(originalScopes);
      const originalKey = [...originalScopes].sort().join('\0');
      const canonicalKey = [...canonicalScopes].sort().join('\0');
      if (originalKey === canonicalKey) continue;
      await tx
        .update(permissionGroups)
        .set({ scopes: canonicalScopes, updatedAt: new Date() })
        .where(eq(permissionGroups.id, group.id));
      const removedScopes = originalScopes.filter((scope) => !canonicalScopes.includes(scope));
      logger.info('Sanitized permission group scopes', { groupId: group.id, groupName: group.name, removedScopes });
    }
  });
}

/** Tool calls that can still run, as migrations 0200 and 0294 select them; finished history keeps its names. */
const PENDING_TOOL_CALL_STATUSES = ['created', 'pending_approval', 'approved', 'running'] as const;

type ScopeSyncTx = Parameters<Parameters<DrizzleClient['transaction']>[0]>[0];

/**
 * The required-scope lists of pending tool calls and sandbox jobs an older release queued, on the current names, as
 * migration 0294 rewrites them: the core checks them against the caller's current scopes, which hold only the current
 * names, so a list left on retired names would cancel work the caller may still do.
 */
async function rewritePendingRequiredScopes(tx: ScopeSyncTx): Promise<{ toolCalls: number; sandboxJobs: number }> {
  const needsRewrite = (scopes: unknown): scopes is string[] =>
    Array.isArray(scopes) && scopes.some((scope) => typeof scope === 'string' && isRetiredScope(scope));
  let toolCalls = 0;
  const calls = await tx
    .select({ id: aiRunToolCalls.id, requiredScopes: aiRunToolCalls.requiredScopes })
    .from(aiRunToolCalls)
    .where(inArray(aiRunToolCalls.status, [...PENDING_TOOL_CALL_STATUSES]))
    .for('update');
  for (const call of calls) {
    if (!needsRewrite(call.requiredScopes)) continue;
    await tx
      .update(aiRunToolCalls)
      .set({ requiredScopes: replaceRetiredScopes(call.requiredScopes) })
      .where(eq(aiRunToolCalls.id, call.id));
    toolCalls += 1;
  }
  let jobs = 0;
  const sandbox = await tx
    .select({ id: sandboxJobs.id, requiredScopes: sandboxJobs.requiredScopes })
    .from(sandboxJobs)
    .for('update');
  for (const job of sandbox) {
    if (!needsRewrite(job.requiredScopes)) continue;
    await tx
      .update(sandboxJobs)
      .set({ requiredScopes: replaceRetiredScopes(job.requiredScopes) })
      .where(eq(sandboxJobs.id, job.id));
    jobs += 1;
  }
  return { toolCalls, sandboxJobs: jobs };
}

/** A group's scopes on the current catalog, plus the retired names an older release still reads (never granting anything here). */
function sanitizeGroupScopes(scopes: readonly string[]): string[] {
  const retired = scopes
    .map((scope) => scope.trim())
    .filter((scope) => isRetiredScope(scope) && isValidInboundScope(scope));
  return [...new Set([...canonicalizeScopes(scopes), ...retired])].sort();
}
