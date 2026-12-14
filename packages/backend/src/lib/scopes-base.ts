/**
 * Unified scope definitions for group and user-specific permissions.
 * Both session users (via group membership) and API tokens use these scopes.
 *
 * Naming convention: domain:resource:action[:qualifier]
 * Resource-scopable scopes support suffixes: e.g. docker:containers:view:node-uuid
 */

export const ALL_SCOPES = [
  'storage:view',
  'storage:create',
  'storage:edit',
  'storage:delete',
  'storage:credentials:reveal',
  'storage:iam',
  'storage:objects:read',
  'storage:objects:write',
  'storage:objects:admin',
  // Link a workload to managed storage (a bucket-scoped key of its own); issuing access keys stays storage:iam.
  'storage:bind',
  'databases:backups:view',
  'databases:backups:manage',
  'databases:backups:run',
  'databases:backups:restore',

  // ── PKI: Certificate Authorities ─────────────────────────────────
  'pki:ca:view',
  'pki:ca:create:root',
  'pki:ca:create:intermediate',
  'pki:ca:edit',
  'pki:ca:export',
  'pki:ca:revoke:root',
  'pki:ca:revoke:intermediate',
  // ── PKI: Certificates ────────────────────────────────────────────
  'pki:cert:view',
  'pki:cert:issue',
  'pki:cert:revoke',
  'pki:cert:export',
  'pki:cert:folders:manage',
  // ── PKI: Certificate Templates ───────────────────────────────────
  'pki:templates:view',
  'pki:templates:create',
  'pki:templates:edit',
  // ── Domains ──────────────────────────────────────────────────────
  'domains:view',
  'domains:create',
  'domains:edit',
  // ── Ingress Routes (proxy-host API resources) ────────────────────
  'proxy:view',
  'proxy:create',
  'proxy:edit',
  'proxy:delete',
  'proxy:raw:read',
  'proxy:advanced',
  'proxy:unrestricted',
  'proxy:maintenance:bypass',
  // ── Pages ─────────────────────────────────────────────────────────
  'pages:view',
  'pages:create',
  'pages:edit',
  'pages:delete',
  'pages:deploy',
  'pages:settings:view',
  'pages:settings:edit',
  // ── Proxy Templates ──────────────────────────────────────────────
  'proxy:templates:view',
  'proxy:templates:manage',
  // ── SSL Certificates ─────────────────────────────────────────────
  'ssl:cert:view',
  'ssl:cert:issue',
  // Renews, reissues, and completes the ACME challenge of an existing certificate. Implied by issue.
  'ssl:cert:renew',
  'ssl:cert:delete',
  // ── Access Control Lists ─────────────────────────────────────────
  'acl:view',
  'acl:create',
  'acl:edit',
  // ── Nodes ────────────────────────────────────────────────────────
  'nodes:details',
  'nodes:create',
  'nodes:delete',
  'nodes:manage',
  'nodes:config:view',
  'nodes:logs',
  'nodes:console',
  'nodes:files:read',
  'nodes:files:write',
  // ── Ingress Groups ───────────────────────────────────────────────
  // Groups live in node folders: both scopes are broad or limited to a node folder (`folder/<id>`).
  'ingress:groups:view',
  'ingress:groups:manage',
  // ── Apps ─────────────────────────────────────────────────────────
  // Qualifiers: `<appId>` (whole app), `env/<envId>` (view, env:manage, promote, operate) and `folder/<id>` (an
  // Apps list folder; create takes the destination folder).
  'apps:view',
  'apps:create',
  'apps:edit',
  'apps:delete',
  'apps:env:manage',
  'apps:promote',
  'apps:operate',
  // ── Administration ───────────────────────────────────────────────
  'admin:users',
  'admin:users:impersonate',
  'admin:groups',
  'admin:audit',
  'audit:siem:view',
  'audit:siem:manage',
  'admin:system',
  'admin:details:certificates',
  'admin:update',
  'admin:alerts',
  // ── Opfield Settings ─────────────────────────────────────────────
  'settings:opfield:view',
  'settings:opfield:edit',
  // ── Integrations: Git (GitLab, GitHub, generic Git) ──────────────
  // One set of scopes for every Git connector: view connectors, manage (and sync) them, use the
  // connector's system credential, and read or write repository content (files, CI, variables,
  // secrets, webhooks, registry). The connector's own provider decides which qualifiers apply.
  // Cloning into the AI sandbox stays GitLab-only.
  'integrations:gitlab:sandbox:clone',
  'integrations:git:view',
  'integrations:git:manage',
  'integrations:git:use',
  'integrations:git:repo:read',
  'integrations:git:repo:write',
  // ── Integrations: external SSH ───────────────────────────────────
  'integrations:ssh:view',
  'integrations:ssh:manage',
  'integrations:ssh:use',
  // ── Integrations: Cloudflare ─────────────────────────────────────
  'integrations:cloudflare:view',
  'integrations:cloudflare:manage',
  // Hosting account access is separate from VM control and account finances.
  'integrations:hosting:view',
  'integrations:hosting:manage',
  'hosting:resources:view',
  'hosting:resources:create',
  // Power, resize, and daemon recovery through the provider. Installing Opfield on a VM stays with create.
  'hosting:resources:manage',
  'hosting:snapshots:view',
  // Create and delete snapshots and arrange them in folders; rollback stays separate (restore).
  'hosting:snapshots:manage',
  'hosting:snapshots:restore',
  'hosting:resources:delete',
  'hosting:billing:view',
  // ── Housekeeping ─────────────────────────────────────────────────
  'housekeeping:view',
  // Run housekeeping and change its settings and schedule.
  'housekeeping:manage',
  // ── Opfield diagnostics ──────────────────────────────────────────
  // Opfield's own state (host, process, database, cache, stack containers, background jobs, API
  // latency and its history) and, separately, the logs of Opfield's own containers.
  'diagnostics:view',
  'diagnostics:logs',
  // ── Licensing ────────────────────────────────────────────────────
  'license:view',
  'license:manage',
  // ── Features ─────────────────────────────────────────────────────
  'ai:workspace:use',
  'feat:ai:use',
  'feat:ai:configure',
  'ai:sandbox:use',
  'ai:sandbox:tier:high',
  'mcp:use',
  // ── Inference ────────────────────────────────────────────────────
  'inference:providers:view',
  'inference:providers:manage',
  'inference:limits:manage',
  'inference:usage:view',
  // ── Docker: Containers ───────────────────────────────────────────
  'docker:containers:view',
  'docker:containers:create',
  'docker:containers:edit',
  'docker:containers:manage',
  'docker:containers:environment',
  // Target of a container link: lets other workloads reach one port of this container or deployment privately.
  'docker:containers:link',
  'docker:containers:delete',
  'docker:containers:console',
  'docker:containers:files:read',
  'docker:containers:files:write',
  'docker:containers:secrets',
  'docker:containers:webhooks',
  'docker:containers:mounts',
  'docker:availability:manage',
  // Folders for containers, deployments, Compose projects, networks, volumes, and images.
  'docker:folders:manage',
  // ── Docker: Compose Projects ─────────────────────────────────────
  'docker:compose:view',
  'docker:compose:create',
  'docker:compose:manage',
  'docker:compose:delete',
  // ── Docker: Images ───────────────────────────────────────────────
  'docker:images:view',
  'docker:images:pull',
  'docker:images:delete',
  // ── Docker: Volumes ──────────────────────────────────────────────
  'docker:volumes:view',
  'docker:volumes:create',
  'docker:volumes:edit',
  'docker:volumes:delete',
  'docker:volumes:files:read',
  'docker:volumes:files:write',
  // ── Docker: Networks ─────────────────────────────────────────────
  'docker:networks:view',
  'docker:networks:create',
  'docker:networks:edit',
  // ── Docker: Registries ───────────────────────────────────────────
  'docker:registries:view',
  'docker:registries:create',
  'docker:registries:edit',
  // Legacy: internal registry access belongs to API tokens now (modules/tokens/token-registry-access.ts). A user who
  // holds these still lets their tokens pull or push the repositories they cover without access to any workload.
  'docker:registries:internal:pull',
  'docker:registries:internal:push',
  // ── Databases ────────────────────────────────────────────────────
  'databases:view',
  'databases:create',
  'databases:edit',
  'databases:delete',
  'databases:query:read',
  'databases:query:write',
  'databases:query:admin',
  'databases:credentials:reveal',
  // Link a workload to a managed database (a database identity of its own) without editing the database.
  'databases:bind',
  // ── Notifications ────────────────────────────────────────────────
  'notifications:alerts:view',
  'notifications:alerts:manage',
  'notifications:webhooks:view',
  'notifications:webhooks:manage',
  // ── External Logging ─────────────────────────────────────────────
  'logs:environments:view',
  'logs:environments:create',
  'logs:environments:edit',
  // Issue and revoke ingest tokens; the token list is part of the environment view.
  'logs:tokens:manage',
  'logs:schemas:view',
  'logs:schemas:create',
  'logs:schemas:edit',
  'logs:read',
  // ── Status Page ──────────────────────────────────────────────────
  'status-page:view',
  'status-page:manage',
  // Create, update, resolve, and delete incidents.
  'status-page:incidents:manage',
] as const;

export type Scope = (typeof ALL_SCOPES)[number];

/**
 * AI Workspace chat, skills, sandbox, and the MCP account gate.
 * `feat:ai:use` is not here: it gates Opfield Inference (a resource, including personal `opfi_` keys).
 */
export const USER_ONLY_SCOPES = [
  'ai:workspace:use',
  'feat:ai:configure',
  'ai:sandbox:use',
  'ai:sandbox:tier:high',
  'mcp:use',
] as const;
/**
 * Scopes that API tokens and OAuth grants (REST and MCP) can never carry. Programmatic access may do
 * everything a user can do with Opfield resources; only browser- or identity-bound capabilities stay
 * here. Every other scope is delegable and stays bounded by the owner's live permissions.
 */
export const PROGRAMMATIC_DENIED_BASE_SCOPES = [
  ...USER_ONLY_SCOPES,
  // Impersonation turns the caller's browser session into another user's session.
  'admin:users:impersonate',
  // Clones into the AI sandbox working copy and additionally requires the user-only ai:sandbox:use.
  'integrations:gitlab:sandbox:clone',
] as const;

export const PROGRAMMATIC_DENIED_SCOPE_SET = new Set<string>(PROGRAMMATIC_DENIED_BASE_SCOPES);

export const API_TOKEN_SCOPES = ALL_SCOPES.filter((scope) => !PROGRAMMATIC_DENIED_SCOPE_SET.has(scope));

/** Opfield MCP delegates exactly the API token scopes; `mcp:use` is the user-account gate, never a grant. */
export const MCP_TOKEN_SCOPES = API_TOKEN_SCOPES.filter((scope) => scope !== 'mcp:use');

/** System-admin group: every scope including admin:system (protected) */
