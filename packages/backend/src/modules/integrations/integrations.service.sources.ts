import { and, desc, eq, isNull } from 'drizzle-orm';
import {
  integrationConnectorCredentials,
  integrationConnectorProjects,
  integrationConnectors,
} from '@/db/schema/index.js';
import { commercialModuleUnavailable } from '@/edition/unavailable.js';
import {
  type GitConnectorGrant,
  type GitRepositoryScopeTarget,
  gitGrantsConnectorWide,
  gitGrantsCover,
  hasGitGrants,
  principalGitConnectorGrants,
  principalGitGrantNeedsLookup,
} from '@/lib/git-scopes.js';
import { AppError } from '@/middleware/error-handler.js';
import type { User } from '@/types.js';
import { matchesScopeTargetSearch, scopeTargetTruncation } from './git-scope-targets.js';
import type { ResolvedGitLabUserCredential } from './gitlab-user-credentials.service.js';
import { assertConnectorOperationAccess } from './integration-permissions.js';
import type { VcsConnectorProvider } from './integration-provider.types.js';
import type { GitLabUserCredentialAuthorizeInput } from './integrations.schemas.js';
import {
  type ConnectorRow,
  type DockerBuildCheckoutCredential,
  type DockerBuildSourceRepository,
  type DockerBuildSourceResolution,
  isPlainRecord,
  type ProjectRow,
} from './integrations.service.core.js';
import { IntegrationsGitLabSupportService } from './integrations.service.gitlab-support.js';
import {
  cachedSourceRepositoryList,
  type SourceRepositoryList,
  sourceRepositoryListCached,
} from './source-repository-lists.js';

interface GitHubRepositorySummary {
  id: number | null;
  name: string;
  fullName: string;
  repositoryUrl: string;
  ownerId?: string | null;
  defaultBranch: string | null;
  archived: boolean;
}

type SourceProvider = 'gitlab' | 'github' | 'git';

export abstract class IntegrationsSourceService extends IntegrationsGitLabSupportService {
  abstract githubListRepositories(user: User, input: { connectorId: string }): Promise<GitHubRepositorySummary[]>;
  /**
   * The connector credential's repositories for the build-source picker (bounded, plus search results past the
   * bound); `complete` is false when the bound may have left matches out.
   */
  protected abstract githubSourceRepositories(
    connector: ConnectorRow,
    search: string
  ): Promise<{ repositories: GitHubRepositorySummary[]; complete: boolean }>;
  abstract githubReadRepositoryFile(
    user: User,
    input: { connectorId: string; repositoryUrl: string; path: string; ref?: string }
  ): Promise<{ path: string; content: string }>;
  abstract gitReadRepositoryFile(
    user: User,
    input: { connectorId: string; repositoryUrl: string; path: string; ref?: string }
  ): Promise<{ path: string; content: string }>;

  async resolveDockerBuildCheckoutCredential(input: {
    connectorId: string;
    repositoryUrl: string;
    repositoryRemoteId: string;
  }): Promise<DockerBuildCheckoutCredential> {
    const [connector] = await this.db
      .select()
      .from(integrationConnectors)
      .where(eq(integrationConnectors.id, input.connectorId))
      .limit(1);
    if (!connector || !['gitlab', 'github', 'git'].includes(connector.provider)) {
      throw new AppError(404, 'SOURCE_CONNECTOR_NOT_FOUND', 'Source connector was not found');
    }
    if (!connector.enabled) throw new AppError(409, 'CONNECTOR_DISABLED', `${connector.name} is disabled`);
    const repositoryUrl = this.normalizeRepositoryUrl(input.repositoryUrl);
    if (new URL(repositoryUrl).host !== new URL(connector.baseUrl).host) {
      throw new AppError(403, 'REPOSITORY_HOST_MISMATCH', 'Repository host does not match the connector host');
    }

    if (connector.provider === 'gitlab') {
      const [deployToken] = await this.db
        .select()
        .from(integrationConnectorCredentials)
        .where(
          and(
            eq(integrationConnectorCredentials.connectorId, connector.id),
            eq(integrationConnectorCredentials.credentialType, 'gitlab_deploy_token'),
            eq(integrationConnectorCredentials.projectRemoteId, input.repositoryRemoteId)
          )
        )
        .orderBy(desc(integrationConnectorCredentials.createdAt))
        .limit(1);
      if (
        deployToken &&
        (!deployToken.expiresAt || deployToken.expiresAt > new Date()) &&
        deployToken.scopes.includes('read_repository') &&
        deployToken.username
      ) {
        return { username: deployToken.username, password: this.decryptToken(deployToken.encryptedSecret) };
      }
    }
    if (!connector.encryptedToken) {
      throw new AppError(
        409,
        'SOURCE_AUTOMATION_CREDENTIAL_MISSING',
        'Automated builds require a connector-owned repository credential'
      );
    }
    return {
      username: connector.username || (connector.provider === 'gitlab' ? 'oauth2' : 'x-access-token'),
      password:
        connector.provider === 'github'
          ? await this.resolveGitHubConnectorToken(connector)
          : this.decryptToken(connector.encryptedToken),
    };
  }

  async getGitLabUserCredentialStatus(
    _connectorId: string,
    _userId: string
  ): Promise<{
    authorized: boolean;
    status: 'missing' | 'valid' | 'invalid';
    tokenMasked: string | null;
    gitlabUserId: string | null;
    gitlabUsername: string | null;
    tokenScopes: string[];
    tokenExpiresAt: Date | null;
    lastValidatedAt: Date | null;
    connectorId: string;
    connectorName: string;
    baseUrl: string;
    patCreationUrl: string;
  }> {
    return commercialModuleUnavailable();
  }

  async authorizeGitLabUserCredential(
    _connectorId: string,
    _input: GitLabUserCredentialAuthorizeInput,
    _userId: string
  ): Promise<{
    authorized: boolean;
    status: 'missing' | 'valid' | 'invalid';
    tokenMasked: string | null;
    gitlabUserId: string | null;
    gitlabUsername: string | null;
    tokenScopes: string[];
    tokenExpiresAt: Date | null;
    lastValidatedAt: Date | null;
    connectorId: string;
    connectorName: string;
    baseUrl: string;
    patCreationUrl: string;
  }> {
    return commercialModuleUnavailable();
  }

  async disconnectGitLabUserCredential(
    _connectorId: string,
    _userId: string
  ): Promise<{
    disconnected: boolean;
  }> {
    return commercialModuleUnavailable();
  }

  async resolvePersonalGitLabAuth(_userId: string, _connectorId: string): Promise<ResolvedGitLabUserCredential | null> {
    return commercialModuleUnavailable();
  }

  async invalidateGitLabUserCredential(_userId: string, _connectorId: string): Promise<void> {
    return commercialModuleUnavailable();
  }

  /**
   * Repositories a Docker or Pages build source can be picked from. The workload scopes authorize the
   * picker; the list holds only repositories the caller may save as a source: those its
   * integrations:git:use covers (unqualified, the connector, a containing group or owner, or the exact
   * repository), the same check assertBuildSourceRepositoryAccess applies on save. Discovery itself uses the
   * connector credential, like source resolution and queued builds.
   */
  async listDockerBuildSourceRepositories(user: User, connectorId: string): Promise<DockerBuildSourceRepository[]> {
    return (await this.findDockerBuildSourceRepositories(user, connectorId)).repositories;
  }

  /**
   * listDockerBuildSourceRepositories with an optional search (name or path). GitLab and generic Git list every
   * synced or allowlisted repository; GitHub reads the credential's repositories up to a page bound and, for a
   * search past it, GitHub's search API and the exact `owner/name`. `truncated` is present when the listing
   * was cut, so the caller should refine the search.
   *
   * A list without a search that calls the provider (GitHub, or GitLab for a caller limited to groups) answers
   * from the last list while it reloads in the background; `refreshing` is then set, and a second call with
   * `awaitRefresh` returns the reloaded list.
   */
  async findDockerBuildSourceRepositories(
    user: User,
    connectorId: string,
    search?: string,
    options: { awaitRefresh?: boolean } = {}
  ): Promise<SourceRepositoryList & { refreshing?: true }> {
    const needle = search?.trim() ?? '';
    const connector = await this.getConnectorRow(connectorId);
    if (!['gitlab', 'github', 'git'].includes(connector.provider)) {
      throw new AppError(400, 'UNSUPPORTED_SOURCE_CONNECTOR', 'Connector does not provide a Git repository');
    }
    if (!connector.enabled) throw new AppError(409, 'CONNECTOR_DISABLED', `${connector.name} is disabled`);
    const provider = connector.provider as SourceProvider;
    const usable = principalGitConnectorGrants(user, 'integrations:git:use', connector.id, provider);
    if (!hasGitGrants(usable)) return { repositories: [] };
    if (needle || !sourceRepositoryListCached(provider, usable)) {
      return this.listSourceRepositories(user, connector, provider, usable, needle);
    }
    return cachedSourceRepositoryList(
      connector.id,
      user.id,
      usable,
      () => this.listSourceRepositories(user, connector, provider, usable, ''),
      options
    );
  }

  private async listSourceRepositories(
    user: User,
    connector: ConnectorRow,
    provider: SourceProvider,
    usable: GitConnectorGrant[],
    needle: string
  ): Promise<SourceRepositoryList> {
    const matches = (repository: DockerBuildSourceRepository) =>
      matchesScopeTargetSearch(needle, repository.fullPath, repository.name);
    // Repository discovery uses the connector credential, never the caller's personal one.
    const sourceActor: User = {
      ...user,
      scopes: ['integrations:git:repo:read', 'integrations:git:use'],
    };

    if (provider === 'gitlab') {
      assertConnectorOperationAccess({
        actor: { userId: sourceActor.id, scopes: sourceActor.scopes },
        provider: 'gitlab',
        operation: 'repository.read',
        requiredScope: 'integrations:git:repo:read',
        capabilities: connector.capabilities,
        requiredCapability: 'repoRead',
        connectorId: connector.id,
        connectorName: connector.name,
      });
      const projects = await this.db
        .select()
        .from(integrationConnectorProjects)
        .where(
          and(
            eq(integrationConnectorProjects.connectorId, connector.id),
            isNull(integrationConnectorProjects.inaccessibleAt)
          )
        )
        .orderBy(integrationConnectorProjects.fullPath);
      const allowlistRows = await this.listAllowlistRows(connector.id);
      const allowed = this.filterAllowedProjects(connector, allowlistRows, projects);
      let permitted = allowed;
      if (!gitGrantsConnectorWide(usable)) {
        for (const grant of usable) {
          permitted = await this.filterGitLabProjectsByGrant(connector, permitted, grant, user);
        }
      }
      const granted = permitted.map((project) => this.toDockerBuildSourceRepository(connector, project));
      return { repositories: granted.filter(matches) };
    }

    if (provider === 'github') {
      const listed = await this.githubSourceRepositories(connector, needle);
      const repositories = listed.repositories.filter((repository) =>
        gitGrantsCover(usable, {
          repositoryId: repository.id === null ? null : String(repository.id),
          containerIds: repository.ownerId ? [repository.ownerId] : [],
        })
      );
      await this.upsertProjectRows(
        connector.id,
        repositories
          .filter((repository) => repository.id !== null && repository.fullName && repository.repositoryUrl)
          .map((repository) => ({
            remoteId: String(repository.id),
            fullPath: repository.fullName,
            name: repository.name,
            webUrl: repository.repositoryUrl,
            defaultBranch: repository.defaultBranch,
            archived: repository.archived,
          }))
      );
      const projectRows = await this.db
        .select()
        .from(integrationConnectorProjects)
        .where(eq(integrationConnectorProjects.connectorId, connector.id));
      const projectIds = new Map(projectRows.map((project) => [project.remoteId, project.id]));
      const found = repositories.flatMap((repository) => {
        if (repository.id === null) return [];
        const projectId = projectIds.get(String(repository.id));
        if (!projectId) return [];
        return [
          {
            connectorId: connector.id,
            connectorName: connector.name,
            projectId,
            provider: 'github' as const,
            remoteId: String(repository.id),
            fullPath: repository.fullName,
            name: repository.name,
            webUrl: repository.repositoryUrl,
            defaultBranch: repository.defaultBranch,
            archived: repository.archived,
          },
        ];
      });
      return { repositories: found.filter(matches), ...scopeTargetTruncation(0, listed.complete) };
    }

    // Generic Git takes connector qualifiers only, so a grant here covers every repository.
    assertConnectorOperationAccess({
      actor: { userId: sourceActor.id, scopes: sourceActor.scopes },
      provider: 'git',
      connectorId: connector.id,
      connectorName: connector.name,
      operation: 'repository.read',
      requiredScope: 'integrations:git:repo:read',
    });
    const entries = (await this.listAllowlistRows(connector.id)).filter((entry) => entry.entryType === 'project');
    await this.upsertProjectRows(
      connector.id,
      entries.map((entry) => ({
        remoteId: entry.remoteId,
        fullPath: entry.fullPath,
        name: entry.name || entry.fullPath,
        webUrl: entry.webUrl || entry.fullPath,
        archived: false,
      }))
    );
    const rows = await this.db
      .select()
      .from(integrationConnectorProjects)
      .where(
        and(
          eq(integrationConnectorProjects.connectorId, connector.id),
          isNull(integrationConnectorProjects.inaccessibleAt)
        )
      )
      .orderBy(integrationConnectorProjects.fullPath);
    const allowlisted = rows.map((project) => this.toDockerBuildSourceRepository(connector, project));
    return { repositories: allowlisted.filter(matches) };
  }

  /**
   * Approving a repository for a Docker or Pages build source (creating the source, or changing its connector,
   * repository or branch) needs integrations:git:use on the repository (unqualified, the connector, a
   * GitLab group or GitHub owner containing it, or the exact project or repository), next to the workload's own
   * permissions. Neither repo:read, an unqualified view nor a personal credential is needed: the build runs with
   * the connector's own credential. Builds and saves that keep the approved repository do not check it again.
   */
  async assertBuildSourceRepositoryAccess(
    user: User,
    input: { connectorId: string; projectId: string }
  ): Promise<void> {
    const [joined] = await this.db
      .select({ connector: integrationConnectors, project: integrationConnectorProjects })
      .from(integrationConnectorProjects)
      .innerJoin(integrationConnectors, eq(integrationConnectors.id, integrationConnectorProjects.connectorId))
      .where(
        and(
          eq(integrationConnectorProjects.id, input.projectId),
          eq(integrationConnectorProjects.connectorId, input.connectorId)
        )
      )
      .limit(1);
    if (!joined || !['gitlab', 'github', 'git'].includes(joined.connector.provider)) {
      throw new AppError(404, 'SOURCE_PROJECT_NOT_FOUND', 'Repository is not available through this connector');
    }
    const { connector, project } = joined;
    const provider = connector.provider as SourceProvider;
    const useScope = 'integrations:git:use';
    const repository = await this.sourceRepositoryScopeTarget(user, provider, connector, project, [useScope]);
    assertConnectorOperationAccess({
      actor: { userId: user.id, scopes: user.scopes, accountScopes: user.accountScopes },
      provider,
      connectorId: connector.id,
      connectorName: connector.name,
      operation: 'source.configure',
      requiredScope: useScope,
      repository,
      project: { remoteId: project.remoteId, fullPath: project.fullPath, name: project.name },
    });
  }

  /** A synced source project as Git scope checks see it; provider IDs are looked up only when a grant needs them. */
  protected async sourceRepositoryScopeTarget(
    user: User,
    provider: SourceProvider,
    connector: ConnectorRow,
    project: ProjectRow,
    requiredScopes: readonly string[]
  ): Promise<GitRepositoryScopeTarget> {
    // A source decides which repository builds run with the connector credential: provider data is read fresh.
    if (provider === 'gitlab') {
      return this.gitLabRepositoryScopeTarget(user, connector, project, requiredScopes, { fresh: true });
    }
    if (provider === 'git') return { connectorId: connector.id, provider };
    // GitHub source rows store the repository ID; owner grants need the owner ID from the API.
    const target: GitRepositoryScopeTarget = { connectorId: connector.id, provider, repositoryId: project.remoteId };
    if (
      !principalGitGrantNeedsLookup(user, requiredScopes, connector.id, provider, { repositoryId: project.remoteId })
    ) {
      return target;
    }
    if (!connector.encryptedToken) return target;
    return this.githubRepositoryScopeTargetById(
      connector,
      await this.resolveGitHubConnectorToken(connector),
      project.remoteId,
      { fresh: true }
    );
  }

  async resolveDockerBuildSource(
    user: User,
    input: { connectorId: string; projectId: string; branch: string }
  ): Promise<DockerBuildSourceResolution> {
    const branch = this.gitRefName(input.branch);
    const [joined] = await this.db
      .select({ connector: integrationConnectors, project: integrationConnectorProjects })
      .from(integrationConnectorProjects)
      .innerJoin(integrationConnectors, eq(integrationConnectors.id, integrationConnectorProjects.connectorId))
      .where(
        and(
          eq(integrationConnectorProjects.id, input.projectId),
          eq(integrationConnectorProjects.connectorId, input.connectorId)
        )
      )
      .limit(1);
    if (!joined || !['gitlab', 'github', 'git'].includes(joined.connector.provider)) {
      throw new AppError(404, 'SOURCE_PROJECT_NOT_FOUND', 'Repository is not available through this connector');
    }
    const connector = joined.connector;
    const project = joined.project;
    if (!connector.enabled) throw new AppError(409, 'CONNECTOR_DISABLED', `${connector.name} is disabled`);
    if (project.inaccessibleAt) {
      throw new AppError(409, 'SOURCE_PROJECT_INACCESSIBLE', 'Repository is no longer visible to this connector');
    }
    if (project.archived)
      throw new AppError(409, 'SOURCE_PROJECT_ARCHIVED', 'Archived repositories cannot be deployed');

    let cloneUrl: string;
    let commitSha: string | null = null;
    if (connector.provider === 'gitlab') {
      assertConnectorOperationAccess({
        actor: { userId: user.id, scopes: user.scopes, accountScopes: user.accountScopes },
        provider: 'gitlab',
        operation: 'repository.read',
        requiredScope: 'integrations:git:repo:read',
        capabilities: connector.capabilities,
        requiredCapability: 'repoRead',
        connectorId: connector.id,
        connectorName: connector.name,
      });
      const allowlistRows = await this.listAllowlistRows(connector.id);
      if (!this.isGitLabProjectAllowed(project, allowlistRows) && connector.allowlistMode !== 'all_visible') {
        throw new AppError(404, 'SOURCE_PROJECT_NOT_FOUND', 'Repository is not available through this connector');
      }
      const provider = this.getProvider('gitlab') as VcsConnectorProvider;
      const resolved = await provider.getBranchAccess(
        this.systemAuthFor(connector),
        this.toProviderProject(project),
        branch
      );
      if (!resolved.exists) throw new AppError(404, 'SOURCE_BRANCH_NOT_FOUND', 'Repository branch was not found');
      commitSha = resolved.commitSha ?? null;
      cloneUrl = `${connector.baseUrl.replace(/\/+$/, '')}/${project.fullPath}.git`;
    } else if (connector.provider === 'github') {
      cloneUrl = this.normalizeRepositoryUrl(project.webUrl || `${connector.baseUrl}/${project.fullPath}`);
      const context = await this.resolveGitRepository(user, 'github', connector.id, cloneUrl);
      const { owner, repository } = this.githubRepositoryIdentity(context.repositoryUrl);
      const response = await this.githubConnectorRequest(
        context.connector,
        context.token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/branches/${encodeURIComponent(branch)}`
      );
      const body = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) throw this.githubRepositoryRequestError(response.status, body);
      const record = isPlainRecord(body) ? body : {};
      const commit = isPlainRecord(record.commit) ? record.commit : {};
      commitSha = typeof commit.sha === 'string' ? commit.sha : null;
      cloneUrl = context.repositoryUrl.endsWith('.git') ? context.repositoryUrl : `${context.repositoryUrl}.git`;
    } else {
      cloneUrl = this.normalizeRepositoryUrl(project.webUrl || project.fullPath);
      commitSha = await this.withGenericGitCheckout(
        user,
        { connectorId: connector.id, repositoryUrl: cloneUrl, ref: branch },
        async (context) => (await this.runGit(['rev-parse', 'HEAD'], context)).stdout.trim()
      );
    }
    if (!commitSha || !/^[0-9a-f]{40,64}$/i.test(commitSha)) {
      throw new AppError(502, 'SOURCE_COMMIT_UNRESOLVED', 'Provider did not return an immutable commit SHA');
    }
    return {
      ...this.toDockerBuildSourceRepository(connector, project),
      cloneUrl,
      branch,
      commitSha: commitSha.toLowerCase(),
    };
  }

  async readDockerBuildSourceFile(
    user: User,
    input: { connectorId: string; projectId: string; repositoryUrl: string; path: string; commitSha: string }
  ): Promise<{ path: string; content: string }> {
    const [joined] = await this.db
      .select({ connector: integrationConnectors, project: integrationConnectorProjects })
      .from(integrationConnectorProjects)
      .innerJoin(integrationConnectors, eq(integrationConnectors.id, integrationConnectorProjects.connectorId))
      .where(
        and(
          eq(integrationConnectorProjects.id, input.projectId),
          eq(integrationConnectorProjects.connectorId, input.connectorId)
        )
      )
      .limit(1);
    if (!joined || !['gitlab', 'github', 'git'].includes(joined.connector.provider)) {
      throw new AppError(404, 'SOURCE_PROJECT_NOT_FOUND', 'Repository is not available through this connector');
    }
    if (joined.connector.provider === 'gitlab') {
      const result = await (this.getProvider('gitlab') as VcsConnectorProvider).readFile(
        this.systemAuthFor(joined.connector),
        {
          project: this.toProviderProject(joined.project),
          path: input.path,
          ref: input.commitSha,
          length: 256_000,
        }
      );
      if (result.truncated) throw new AppError(413, 'COMPOSE_FILE_TOO_LARGE', 'Compose file exceeds 256 KiB');
      return { path: result.path, content: result.content };
    }
    const repositoryUrl = joined.project.webUrl || input.repositoryUrl;
    if (joined.connector.provider === 'github') {
      return this.githubReadRepositoryFile(user, {
        connectorId: input.connectorId,
        repositoryUrl,
        path: input.path,
        ref: input.commitSha,
      });
    }
    return this.gitReadRepositoryFile(user, {
      connectorId: input.connectorId,
      repositoryUrl,
      path: input.path,
      ref: input.commitSha,
    });
  }

  async reconcileDockerSourceWebhook(input: {
    connectorId: string;
    projectId: string;
    callbackUrl: string;
    secret: string;
  }): Promise<{ provider: 'gitlab' | 'github'; id: string } | null> {
    const [joined] = await this.db
      .select({ connector: integrationConnectors, project: integrationConnectorProjects })
      .from(integrationConnectorProjects)
      .innerJoin(integrationConnectors, eq(integrationConnectors.id, integrationConnectorProjects.connectorId))
      .where(
        and(
          eq(integrationConnectorProjects.id, input.projectId),
          eq(integrationConnectorProjects.connectorId, input.connectorId)
        )
      )
      .limit(1);
    if (!joined?.connector.enabled) return null;
    if (joined.connector.provider === 'gitlab') {
      const provider = this.getProvider('gitlab') as VcsConnectorProvider;
      const auth = this.systemAuthFor(joined.connector);
      const project = this.toProviderProject(joined.project);
      const hooks = await provider.listProjectWebhooks(auth, project);
      const existing = hooks.find((hook) => hook.url === input.callbackUrl);
      const hook = await provider.createOrUpdateProjectWebhook(auth, project, {
        id: existing?.id,
        url: input.callbackUrl,
        token: input.secret,
        pushEvents: true,
        mergeRequestsEvents: false,
        tagPushEvents: false,
        jobEvents: false,
        pipelineEvents: false,
        enableSslVerification: true,
      });
      return { provider: 'gitlab', id: String(hook.id) };
    }
    if (joined.connector.provider !== 'github' || !joined.connector.encryptedToken) return null;
    const token = await this.resolveGitHubConnectorToken(joined.connector);
    const repositoryUrl = this.normalizeRepositoryUrl(
      joined.project.webUrl || `${joined.connector.baseUrl}/${joined.project.fullPath}`
    );
    const { owner, repository } = this.githubRepositoryIdentity(repositoryUrl);
    const basePath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/hooks`;
    const listed = await this.githubConnectorRequest(joined.connector, token, basePath);
    const listBody = (await listed.json().catch(() => null)) as unknown;
    if (!listed.ok) throw this.githubRepositoryRequestError(listed.status, listBody);
    const hooks = Array.isArray(listBody) ? listBody : [];
    const existing = hooks.find((candidate) => {
      if (!isPlainRecord(candidate)) return false;
      const config = isPlainRecord(candidate.config) ? candidate.config : {};
      return config.url === input.callbackUrl;
    });
    const existingId = isPlainRecord(existing) && typeof existing.id === 'number' ? existing.id : null;
    const response = await this.githubConnectorRequest(
      joined.connector,
      token,
      existingId ? `${basePath}/${existingId}` : basePath,
      {
        method: existingId ? 'PATCH' : 'POST',
        body: JSON.stringify({
          name: 'web',
          active: true,
          events: ['push'],
          config: { url: input.callbackUrl, content_type: 'json', insecure_ssl: '0', secret: input.secret },
        }),
      }
    );
    const body = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw this.githubRepositoryRequestError(response.status, body);
    const id = isPlainRecord(body) && typeof body.id === 'number' ? body.id : existingId;
    if (!id) throw new AppError(502, 'GITHUB_WEBHOOK_INVALID', 'GitHub did not return a webhook id');
    return { provider: 'github', id: String(id) };
  }

  async removeDockerSourceWebhook(input: {
    connectorId: string;
    projectId: string;
    providerId: string;
  }): Promise<boolean> {
    const [providerName, hookIdValue] = input.providerId.split(':', 2);
    if (!providerName || !hookIdValue || !['gitlab', 'github'].includes(providerName)) return false;
    const hookId = Number(hookIdValue);
    if (!Number.isSafeInteger(hookId) || hookId <= 0) return false;

    const [joined] = await this.db
      .select({ connector: integrationConnectors, project: integrationConnectorProjects })
      .from(integrationConnectorProjects)
      .innerJoin(integrationConnectors, eq(integrationConnectors.id, integrationConnectorProjects.connectorId))
      .where(
        and(
          eq(integrationConnectorProjects.id, input.projectId),
          eq(integrationConnectorProjects.connectorId, input.connectorId)
        )
      )
      .limit(1);
    if (!joined || joined.connector.provider !== providerName) return false;

    if (providerName === 'gitlab') {
      const provider = this.getProvider('gitlab') as VcsConnectorProvider;
      await provider.deleteProjectWebhook(
        this.systemAuthFor(joined.connector),
        this.toProviderProject(joined.project),
        hookId
      );
      return true;
    }

    if (!joined.connector.encryptedToken) return false;
    const token = await this.resolveGitHubConnectorToken(joined.connector);
    const repositoryUrl = this.normalizeRepositoryUrl(
      joined.project.webUrl || `${joined.connector.baseUrl}/${joined.project.fullPath}`
    );
    const { owner, repository } = this.githubRepositoryIdentity(repositoryUrl);
    const response = await this.githubConnectorRequest(
      joined.connector,
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/hooks/${hookId}`,
      { method: 'DELETE' }
    );
    if (response.status === 404) return true;
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as unknown;
      throw this.githubRepositoryRequestError(response.status, body);
    }
    return true;
  }
}
