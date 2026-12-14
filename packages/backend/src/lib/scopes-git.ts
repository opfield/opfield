/**
 * Git integration scope qualifiers (grammar only; matching lives in git-scopes.ts).
 *
 * Qualifiers are stable IDs, never names or paths:
 * - `<connectorId>`: every repository of one connector;
 * - GitLab `<connectorId>/group/<groupId>` (the group, its subgroups and their projects) or
 *   `<connectorId>/project/<projectId>`;
 * - GitHub `<connectorId>/owner/<ownerId>` (an organization or user) or `<connectorId>/repo/<repoId>`;
 * - generic Git takes the connector only.
 * Connector administration (`manage`) is unqualified or connector-level only.
 *
 * `integrations:git:*` covers every provider: which qualifier kinds apply is decided by the provider of the connector
 * the qualifier names, never by the scope name. `integrations:gitlab:sandbox:clone` stays GitLab's own.
 */

export const GIT_SCOPE_PROVIDERS = ['gitlab', 'github', 'git'] as const;
export type GitScopeProvider = (typeof GIT_SCOPE_PROVIDERS)[number];

/**
 * Scopes a connector, group/owner or project/repository qualifier can limit. The order matches the
 * frontend `GIT_TARGET_SCOPES` list (scope-resource-restrictions.ts).
 */
export const GIT_REPOSITORY_SCOPABLE = [
  'integrations:gitlab:sandbox:clone',
  'integrations:git:view',
  'integrations:git:use',
  'integrations:git:repo:read',
  'integrations:git:repo:write',
] as const;

/** Connector administration: unqualified, or limited to one connector. */
export const GIT_CONNECTOR_SCOPABLE = ['integrations:git:manage'] as const;

export const GIT_SCOPABLE: readonly string[] = [...GIT_REPOSITORY_SCOPABLE, ...GIT_CONNECTOR_SCOPABLE];

export type GitQualifierKind = 'connector' | 'group' | 'project' | 'owner' | 'repo';

/** The container (group/owner) and repository (project/repo) qualifier names of each provider. */
export const GIT_TARGET_KINDS: Readonly<
  Record<GitScopeProvider, { container: 'group' | 'owner'; repository: 'project' | 'repo' } | null>
> = {
  gitlab: { container: 'group', repository: 'project' },
  github: { container: 'owner', repository: 'repo' },
  git: null,
};

export interface GitScopeQualifier {
  connectorId: string;
  kind: GitQualifierKind;
  /** The group, project, owner or repository ID; null for a connector qualifier. */
  id: string | null;
}

const GIT_SCOPABLE_SET = new Set<string>(GIT_SCOPABLE);
const GIT_CONNECTOR_SCOPABLE_SET = new Set<string>(GIT_CONNECTOR_SCOPABLE);
/** Connector IDs are stored lowercase; an uppercase qualifier would never match a request. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROVIDER_ID = /^[1-9][0-9]{0,19}$/;
const QUALIFIER_KINDS = new Set<string>(['group', 'project', 'owner', 'repo']);

/**
 * The Git scope provider of a connector (`integration_connectors.provider`). A connector of any other provider takes
 * connector qualifiers only, like a generic Git one.
 */
export function gitScopeProviderFor(connectorProvider: string): GitScopeProvider {
  return (GIT_SCOPE_PROVIDERS as readonly string[]).includes(connectorProvider)
    ? (connectorProvider as GitScopeProvider)
    : 'git';
}

/** Whether a base scope takes Git qualifiers. */
export function isGitScopeBase(base: string): boolean {
  return GIT_SCOPABLE_SET.has(base);
}

/**
 * The provider named by a Git base scope (`integrations:<provider>:...`), or null for any other scope: `gitlab` for
 * the sandbox clone, `git` (every provider) for the rest.
 */
export function gitScopeProviderOf(base: string): GitScopeProvider | null {
  if (!GIT_SCOPABLE_SET.has(base)) return null;
  return base.split(':')[1] as GitScopeProvider;
}

/**
 * The group/owner and project/repository qualifier kinds a Git scope takes on a connector of `connectorProvider`
 * (`integration_connectors.provider`), or null when it takes the connector only. Connector administration takes the
 * connector only; the GitLab sandbox clone takes GitLab kinds whatever the connector says.
 */
export function gitQualifierKinds(
  base: string,
  connectorProvider: GitScopeProvider
): { container: 'group' | 'owner'; repository: 'project' | 'repo' } | null {
  const named = gitScopeProviderOf(base);
  if (!named || GIT_CONNECTOR_SCOPABLE_SET.has(base)) return null;
  return GIT_TARGET_KINDS[named === 'git' ? connectorProvider : named];
}

/** The qualifier kinds a Git base scope may carry before the connector is known (input validation). */
function acceptedQualifierKinds(base: string): Set<GitQualifierKind> {
  const named = gitScopeProviderOf(base);
  if (!named || GIT_CONNECTOR_SCOPABLE_SET.has(base)) return new Set();
  if (named !== 'git') {
    const kinds = GIT_TARGET_KINDS[named];
    return new Set(kinds ? [kinds.container, kinds.repository] : []);
  }
  return new Set<GitQualifierKind>(['group', 'project', 'owner', 'repo']);
}

function expectedQualifiers(base: string): string {
  const kinds = [...acceptedQualifierKinds(base)];
  return ['<connectorId>', ...kinds.map((kind) => `<connectorId>/${kind}/<id>`)].join(', ');
}

/** Parse a qualifier's shape without checking which provider may use it. */
export function parseGitScopeQualifier(qualifier: string): GitScopeQualifier | null {
  const segments = qualifier.split('/');
  if (!UUID.test(segments[0] ?? '')) return null;
  if (segments.length === 1) return { connectorId: segments[0], kind: 'connector', id: null };
  if (segments.length !== 3 || !QUALIFIER_KINDS.has(segments[1]) || !PROVIDER_ID.test(segments[2])) return null;
  return { connectorId: segments[0], kind: segments[1] as GitQualifierKind, id: segments[2] };
}

/**
 * A path qualifier accepted on save only (`<connectorId>/group/path/team/sub`, `<connectorId>/repo/path/org/app`):
 * the save looks the path up and stores `<connectorId>/<kind>/<id>` instead. It never appears in stored scopes.
 */
export interface GitScopePathQualifier {
  connectorId: string;
  kind: 'group' | 'project' | 'owner' | 'repo';
  path: string;
}

const PATH_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/** Parse a save-time path qualifier; null for every other qualifier. */
export function parseGitScopePathQualifier(qualifier: string): GitScopePathQualifier | null {
  const segments = qualifier.split('/');
  if (segments.length < 4 || segments[2] !== 'path' || !UUID.test(segments[0] ?? '')) return null;
  if (!QUALIFIER_KINDS.has(segments[1] ?? '')) return null;
  const path = segments.slice(3);
  if (!path.every((segment) => PATH_SEGMENT.test(segment))) return null;
  return {
    connectorId: segments[0]!,
    kind: segments[1] as GitScopePathQualifier['kind'],
    path: path.join('/'),
  };
}

/**
 * Why a save-time path qualifier cannot follow a Git base scope, or null when it can. The save resolves the path on
 * the named connector and checks the kind against that connector's provider.
 */
export function gitScopePathQualifierIssue(base: string, qualifier: string): string | null {
  const provider = gitScopeProviderOf(base);
  const parsed = parseGitScopePathQualifier(qualifier);
  if (!provider || !parsed) return 'Git scope path targets must be <connectorId>/<kind>/path/<path>';
  const kinds = acceptedQualifierKinds(base);
  if (kinds.size === 0) return `${base} can only be restricted to a connector`;
  if (!kinds.has(parsed.kind)) {
    return `${base} path targets must be ${[...kinds].map((kind) => `<connectorId>/${kind}/path/<path>`).join(' or ')}`;
  }
  return null;
}

/**
 * Why a qualifier cannot follow a Git base scope, or null when it can. The kind is checked against the connector's
 * provider where the connector is known (saves resolve it; checks ignore a kind the connector does not have).
 */
export function gitScopeQualifierIssue(base: string, qualifier: string): string | null {
  if (!gitScopeProviderOf(base)) return `${base} is not a Git integration scope`;
  const parsed = parseGitScopeQualifier(qualifier);
  const kinds = acceptedQualifierKinds(base);
  if (kinds.size === 0) {
    return parsed?.kind === 'connector' ? null : `${base} can only be restricted to a connector: <connectorId>`;
  }
  if (!parsed) return `Git scope targets must be ${expectedQualifiers(base)}`;
  if (parsed.kind === 'connector' || kinds.has(parsed.kind)) return null;
  return `${base} targets must be ${expectedQualifiers(base)}`;
}
