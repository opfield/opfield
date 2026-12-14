import { and, eq, inArray, isNotNull, ne, or, type SQL, sql } from 'drizzle-orm';
import type { DrizzleExecutor } from '@/db/client.js';
import { domains } from '@/db/schema/domains.js';
import { proxyHosts } from '@/db/schema/proxy-hosts.js';
import { hasScope } from '@/lib/permissions.js';
import { AppError } from '@/middleware/error-handler.js';
import { APP_FAMILY_TABLES } from '@/modules/apps/app-families.js';
import { proxyHostsServedByNode } from '@/modules/ingress-groups/ingress-nodes.js';
import { getRegisteredDomainCandidates } from './proxy-domain-node.js';

/**
 * Who may claim a hostname for a new or changed route, a new domain or a new certificate. Checked when names are added
 * (a route's create or update, a domain create, a certificate request); routes, domains and certificates that already
 * serve a name keep serving and renewing it.
 *
 * - A name that is a registered domain, or that a registered wildcard domain covers, needs domains:view on that
 *   domain, or a destination folder in the same app environment as the domain's folder.
 * - An exact name that another enabled route's wildcard covers on the same ingress nodes (nginx prefers the exact
 *   name, so it would take that traffic) needs proxy:edit on that route, or a folder in the same app environment.
 * - A certificate name that enabled routes serve needs proxy:edit on each of them.
 */

export type HostnameDestinationFamily = 'routes' | 'certificates' | 'domains';

export interface HostnameDestination {
  family: HostnameDestinationFamily;
  folderId?: string | null;
}

function normalizeNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean))];
}

function hostnameNotAuthorized(name: string, requiredScope: string): AppError {
  return new AppError(403, 'FORBIDDEN', `The name ${name} belongs to a domain or route this account has no access to`, {
    name,
    requiredScope,
  });
}

/** The app environment a folder of the family belongs to, or null (no folder, or a folder outside apps). */
async function folderEnvironmentId(
  db: DrizzleExecutor,
  family: HostnameDestinationFamily,
  folderId: string | null | undefined
): Promise<string | null> {
  if (!folderId) return null;
  const { table } = APP_FAMILY_TABLES[family];
  const [row] = (await (db as any)
    .select({ environmentId: table.appEnvironmentId })
    .from(table)
    .where(and(eq(table.id, folderId), isNotNull(table.appId)))
    .limit(1)) as Array<{ environmentId: string | null }>;
  return row?.environmentId ?? null;
}

/** Wildcards that cover a name in nginx (`*.corp.com` covers `a.corp.com`, `a.b.corp.com` and `*.a.corp.com`). */
export function coveringWildcards(name: string): string[] {
  const normalized = name.trim().toLowerCase();
  const base = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
  const labels = base.split('.').filter(Boolean);
  const wildcards: string[] = [];
  for (let index = 1; index < labels.length; index += 1) wildcards.push(`*.${labels.slice(index).join('.')}`);
  return wildcards;
}

/** Refuses names covered by a registered domain the caller has no authority over (see the module comment). */
export async function assertRegisteredHostnameAuthority(
  db: DrizzleExecutor,
  scopes: readonly string[],
  names: readonly string[],
  destination: HostnameDestination
): Promise<void> {
  const requested = normalizeNames(names);
  if (requested.length === 0) return;
  const candidates = getRegisteredDomainCandidates(requested);
  const registered = await db
    .select({ id: domains.id, domain: domains.domain, folderId: domains.folderId })
    .from(domains)
    .where(inArray(sql`lower(${domains.domain})`, candidates));
  const foreign = registered.filter((domain) => !hasScope(scopes, `domains:view:${domain.id}`));
  if (foreign.length === 0) return;
  const destinationEnvironment = await folderEnvironmentId(db, destination.family, destination.folderId);
  for (const domain of foreign) {
    if (
      destinationEnvironment &&
      (await folderEnvironmentId(db, 'domains', domain.folderId)) === destinationEnvironment
    )
      continue;
    const registeredName = domain.domain.toLowerCase();
    const name =
      requested.find((candidate) => getRegisteredDomainCandidates([candidate]).includes(registeredName)) ??
      registeredName;
    throw hostnameNotAuthorized(name, `domains:view:${domain.id}`);
  }
}

/**
 * Refuses exact names that a wildcard of another enabled route covers on the ingress nodes the route is served on,
 * unless the caller may edit that route or it is in the same app environment.
 */
export async function assertWildcardRouteCoverageAuthority(
  db: DrizzleExecutor,
  scopes: readonly string[],
  nodeIds: readonly string[],
  names: readonly string[],
  route: { folderId?: string | null; excludeHostId?: string }
): Promise<void> {
  const requested = normalizeNames(names);
  const wildcards = [...new Set(requested.flatMap(coveringWildcards))];
  if (wildcards.length === 0 || nodeIds.length === 0) return;
  const served = or(...[...new Set(nodeIds)].map((nodeId) => proxyHostsServedByNode(db, nodeId))) as SQL;
  const covering = await db
    .select({ id: proxyHosts.id, folderId: proxyHosts.folderId, domainNames: proxyHosts.domainNames })
    .from(proxyHosts)
    .where(
      and(
        served,
        eq(proxyHosts.enabled, true),
        route.excludeHostId ? ne(proxyHosts.id, route.excludeHostId) : undefined,
        sql`exists (select 1 from jsonb_array_elements_text(${proxyHosts.domainNames}) as served(name) where lower(served.name) in (${sql.join(
          wildcards.map((wildcard) => sql`${wildcard}`),
          sql`, `
        )}))`
      )
    );
  const foreign = covering.filter((host) => !hasScope(scopes, `proxy:edit:${host.id}`));
  if (foreign.length === 0) return;
  const routeEnvironment = await folderEnvironmentId(db, 'routes', route.folderId);
  for (const host of foreign) {
    if (routeEnvironment && (await folderEnvironmentId(db, 'routes', host.folderId)) === routeEnvironment) continue;
    const hostWildcards = new Set((host.domainNames ?? []).map((name) => name.toLowerCase()));
    const name =
      requested.find((candidate) => coveringWildcards(candidate).some((wildcard) => hostWildcards.has(wildcard))) ??
      requested[0]!;
    throw hostnameNotAuthorized(name, `proxy:edit:${host.id}`);
  }
}

/** Refuses certificate names that enabled routes serve unless the caller may edit every one of those routes. */
export async function assertServedHostnameAuthority(
  db: DrizzleExecutor,
  scopes: readonly string[],
  names: readonly string[]
): Promise<void> {
  const requested = normalizeNames(names);
  if (requested.length === 0) return;
  const serving = await db
    .select({ id: proxyHosts.id, domainNames: proxyHosts.domainNames })
    .from(proxyHosts)
    .where(
      and(
        eq(proxyHosts.enabled, true),
        sql`exists (select 1 from jsonb_array_elements_text(${proxyHosts.domainNames}) as served(name) where lower(served.name) in (${sql.join(
          requested.map((name) => sql`${name}`),
          sql`, `
        )}))`
      )
    );
  const foreign = serving.find((host) => !hasScope(scopes, `proxy:edit:${host.id}`));
  if (!foreign) return;
  const servedNames = new Set((foreign.domainNames ?? []).map((name) => name.toLowerCase()));
  throw hostnameNotAuthorized(
    requested.find((name) => servedNames.has(name)) ?? requested[0]!,
    `proxy:edit:${foreign.id}`
  );
}
