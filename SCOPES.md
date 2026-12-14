# Permission Scopes

All scopes follow `domain:resource:action[:qualifier]`. Resource-scopable scopes may be limited with a resource suffix, for example `logs:schemas:view:<schemaId>`.

## Built-in Groups

| Group | Description |
|-------|-------------|
| `system-admin` | All canonical scopes, including protected `admin:system`. |
| `admin` | Curated broad access: every scope except `admin:system`, `admin:users:impersonate`, `settings:opfield:edit`, `nodes:console`, the `hosting:*` and `integrations:hosting:*` scopes, Docker registry create and edit (edit includes delete), and the legacy `docker:registries:internal:*` scopes (registry access is set per API token). |
| `operator` | Operational access for day-to-day storage (with `storage:objects:write`, without credential reveal, IAM keys, or bucket admin), database backups (without restore), PKI, proxy, Pages, SSL, ACL, node, database, notification, and logging read/query work. Creates and deploys Docker containers, deployments and Compose projects (image pull, secrets, console, Git connectors with `integrations:git:use` for build sources; `manage` also moves workloads between nodes), without delete, mounts, container file reads and writes, or repository content (`repo:read`/`repo:write`). |
| `viewer` | Read-only view/discovery access, including Git (`integrations:git:view`) and Cloudflare connectors. Reads that can reveal secrets stay out: Docker volume files and notification webhooks. The logging environment view lists ingest token names, never their values. |
| `guest` | Authenticated account access without infrastructure permissions. |

## Access Lines

The Console shows the scopes of a permission group, a user, an API token, and an OAuth request as access lines. A line is a view over ordinary scopes: saving stores plain scopes, and the API and MCP stay scope-based.

- A resource line is a role in a place: everywhere (unqualified scopes), in a project folder (`<scope>:folder/<folderId>` in each covered type's own folder tree, picked by the same folder path), or on specific resources (`<scope>:<resourceId>`; creation scopes are left out, since they name a destination). A type whose tree has no folder with that path is left out of the line.
- "May delete resources" adds the type's delete scope. Only Developer and Operator can delete. Types whose edit scope also deletes (domains) delete with the role that edits.
- A Git line is a level on one connector (or on every Git connector), for every repository, one GitLab group or GitHub owner (with the repositories added later), or some repositories. Use is `view` and `use`; Read code adds `repo:read`; Edit code and CI adds `repo:write`.
- Scopes no line covers show as one Custom scopes line. Review scopes opens the scope picker over the raw scopes; applying it rebuilds the lines.
- A user's own lines are their additional permissions; lines from their groups show with the group name and change in the group. A group shows its parent group's lines the same way.
- An API token line wider than its owner's access shows what it really does, and saving keeps only that part, since a token never holds more than its owner.

| Type | Viewer | Deployer | Developer | Operator | May delete |
|------|--------|----------|-----------|----------|------------|
| Containers and deployments | `docker:containers:view` | + `manage` | + `create`, `edit`, `environment`, `link` | + `secrets`, `console`, `webhooks` | `docker:containers:delete` |
| Compose projects | `docker:compose:view` | + `manage` | + `create` | same as Developer | `docker:compose:delete` |
| Routes | `proxy:view` | same as Viewer | + `create`, `edit` | + `maintenance:bypass` | `proxy:delete` |
| Domains | `domains:view` | same as Viewer | same as Viewer | + `create`, `edit` | `domains:edit` |
| SSL certificates | `ssl:cert:view` | same as Viewer | + `issue` | + `renew` | `ssl:cert:delete` |
| Databases | `databases:view` | same as Viewer | + `bind`, `query:read` | `view`, `create`, `edit`, `query:read`, `query:write`, `query:admin` | `databases:delete` |
| Object storage | `storage:view` | same as Viewer | + `objects:read` | + `create`, `edit`, `objects:write` | `storage:delete` |
| Pages | `pages:view` | + `deploy` | + `create` | + `edit` | `pages:delete` |

Viewer and Operator match the built-in `viewer` and `operator` groups type by type. Stored scopes become lines in a fixed order: roles everywhere, then per folder path, then on resources, then Git, then custom scopes; equal scope sets take the smaller role.

## Programmatic Access

Opfield has four token families:

| Prefix | Purpose |
|--------|---------|
| `opf_` | API token for REST API automation. |
| `opfo_` | OAuth access token for one OAuth resource. |
| `opfl_` | External logging ingest token. |
| `opfi_` | Dedicated Opfield Inference runtime token. |

OAuth tokens are bound to exactly one resource:

| Resource | URL path | Accepted by |
|----------|----------|-------------|
| Opfield API | `/api` | REST API routes |
| Opfield MCP | `/api/mcp` | Remote MCP endpoint |

The REST API accepts browser sessions, `opf_` API tokens, and `opfo_` OAuth tokens issued for the Opfield API resource. The MCP endpoint accepts only `opfo_` OAuth tokens issued for the Opfield MCP resource; API tokens, browser cookies, logging tokens, and inference tokens are rejected. Inference data-plane routes accept only `opfi_` tokens.

OAuth lifetime behavior is resource-specific:

- Opfield API OAuth uses expiring access tokens and refresh-token renewal.
- Opfield MCP OAuth is intended for long-lived MCP access and does not rely on refresh-token churn during normal use.

Delegated API/OAuth scopes are always bounded by the owning user's current effective scopes. Revoking or editing a user's group permissions also reduces the effective permissions of that user's existing tokens.

## Scope Evaluation Behavior

Opfield evaluates scopes with exact, broad, resource-scoped, and implied-scope rules:

- A broad resource-scopable scope grants access to every resource for that base scope. For example, `proxy:view` grants `proxy:view:<hostId>`.
- A resource-scoped scope grants access only to that resource. For example, `proxy:edit:<hostA>` grants read/edit access to `hostA`, but not to `hostB` and not to broad `proxy:view`.
- List APIs and list pages are derived from view/detail permissions. Broad view lists every visible resource of that type; resource-scoped view lists only matching rows.
- Every scope belongs to a family named by its longest prefix that has a view scope (`proxy:*` → `proxy:view`, `docker:containers:*` → `docker:containers:view`, `nodes:*` → `nodes:details`, `integrations:git:*` → `integrations:git:view`). Any action scope in a family implies the family's view scope, including delete scopes: `proxy:edit` and `proxy:delete` both satisfy `proxy:view`. The rule is generated from the catalog (`packages/backend/src/lib/scopes-implications.ts`) and shipped unchanged to the web UI.
- Creation scopes (every `*:create*` scope, `docker:images:pull`, `ssl:cert:issue`, and `pki:cert:issue`) name a destination and never imply any view, whatever their qualifier (broad, `folder/`, `node/`, `account/`, or a bare node ID): `proxy:create` does not satisfy `proxy:view`, and `proxy:create:folder/F` does not satisfy `proxy:view:folder/F`. Folder trees and node pickers accept creation scopes on their own to show the destinations a creator may use. `hosting:snapshots:manage:<vmId>` (not a creation scope) implies that VM's snapshot view. `ssl:cert:issue` also implies `ssl:cert:renew` with the same qualifier, but never what renewal implies.
- `proxy:maintenance:bypass` (a browser maintenance code) and the legacy `docker:registries:internal:pull` / `:push` imply nothing.
- API tokens and OAuth/MCP grants expand their own folder and node targets before they are bounded by the owner's current (expanded) permissions, and are never expanded afterwards, so a token can never reach a resource its owner cannot.
- A few explicit rules complete it: access tiers (`storage:objects:admin` ⊇ `write` ⊇ `read`, `databases:query:admin` ⊇ `write` ⊇ `read`), `logs:read` and `logs:tokens:manage` imply `logs:environments:view`, `nodes:manage` implies `nodes:config:view`, which implies `nodes:details`, `docker:availability:manage` implies `docker:containers:view`, `hosting:snapshots:manage` implies `hosting:resources:view`, `integrations:gitlab:sandbox:clone` implies `integrations:git:view`, `docker:containers:secrets` implies `docker:containers:environment` (secret values reach the workload as environment variables), and `databases:edit` and `storage:iam` imply `databases:bind` and `storage:bind` (linking workloads used to need them). View scopes never imply another family's view otherwise; for example `proxy:templates:view` does not grant `proxy:view`.
- Implied scopes keep the same resource boundary. For example, `databases:query:read:<databaseId>` makes that database visible in a filtered database list, but does not grant global `databases:view`; `docker:containers:manage:<nodeId>` satisfies `docker:containers:view:<nodeId>/<resourceId>`.
- `logs:schemas:view:<schemaId>` does not imply global `logs:schemas:view`. Resource-scoped schema view/edit access can list only the matching schema rows.
- Each section's folders are managed with its edit scope: `domains:edit`, `proxy:edit`, `ssl:cert:issue`, `pki:ca:edit`, `pki:templates:edit`, `proxy:templates:manage`, `nodes:manage`, `admin:users`, `admin:groups`, `databases:edit`, `storage:edit`, `pages:edit`, `apps:edit`, `logs:environments:edit`, `logs:schemas:edit`, `notifications:alerts:manage`, `notifications:webhooks:manage` and `acl:edit`. Two sections keep a folder-tree scope that grants full folder-tree visibility and folder mutation rights but not item visibility: `pki:cert:folders:manage` and `docker:folders:manage` (a Docker folder grant covers the subtree in that folder's own Docker list). `pki:templates:edit` takes a folder qualifier only, since certificate templates are not resource-scopable. Moving or reordering items still requires the matching item edit or manage scope.
- Folder management can be limited to a folder: `<scope>:folder/<folderId>` on any of these scopes. Such a grant shows that folder and its subfolders and manages what is inside it: creating, renaming, moving, reordering and deleting its subfolders, and moving or reordering items in them. It never renames, moves or deletes the granted folder itself and never touches the top level. Moving a folder needs folder management where it leaves and where it lands; moving items needs it at each item's current folder and at the destination.
- A folder cannot be moved next to a folder with the same name (compared case-insensitively, ignoring surrounding spaces).
- App action scopes (`apps:view`, `apps:edit`, `apps:delete`, `apps:env:manage`, `apps:promote`, `apps:operate`) also take `folder/<id>` of the Apps list and then cover every app in that folder and its subfolders.
- Moving or reordering Page Projects between folders requires `pages:edit` on the folders involved and `pages:edit:<projectId>` for every affected Project.
- Every resource-qualified Pages scope uses the Page Project ID, including Deployment, Tag, and deploy-token operations.
- Docker container scopes accept either `<nodeId>` for every container and deployment on a node or `<nodeId>/<stableResourceId>` for exactly one standalone container or blue/green deployment. Node grants cover their child resources; child grants do not cover siblings.
- Changing an existing container or deployment is authorized on the workload itself. A new image or tag (container update or recreate, deployment deploy or update, AI/MCP tools) needs `docker:containers:edit`, `docker:containers:environment` and `docker:containers:secrets` (deploy also `manage`) on the workload, because the new code receives its environment and secrets; those scopes authorize pulling the image, as `docker:containers:create` does at creation, so `docker:images:pull` is not needed. A Compose revision needs `docker:compose:manage`. An environment-only change needs only `docker:containers:environment` and a secrets-only change only `docker:containers:secrets`, including the container recreate it causes (`PUT .../env`, an update with `env` alone, AI `update_env`) and saving a deployment's environment alone; the deploy that rolls a deployment's saved environment out keeps `manage`. The secret list returns the keys with `docker:containers:environment` and the values only with `docker:containers:secrets`. Attaching an Opfield-managed volume (create, recreate, duplicate, deployment create or update, archive import into an existing volume) needs `docker:volumes:view` (or `edit`) on each newly attached volume plus the workload's own create or edit; `docker:containers:mounts` is needed only for legacy host bind mounts.
- Recreate and in-place update workflows preserve a standalone container's stable resource ID. Cross-node migration rewrites child grants to the target node. Explicit container or deployment deletion removes child grants, so a later same-name resource does not inherit access.
- When an API/OAuth token asks for a broad scope but the owning user has only resource-scoped access, Opfield narrows the effective token scope to the resource-scoped variant.
- Folder-scopable scopes accept `<scope>:folder/<folderId>`; the grant covers the folder, its subfolders, and every resource currently inside them. Node-bound families (routes, Pages, storage, databases, Docker, hosted VM snapshots and resources) and every creation scope accept `<scope>:node/<nodeId>`. Logging token scopes resolve folder grants through logging environment folders; `docker:availability:manage` through the granted container or Compose folder. `pki:ca:view`, `pki:ca:edit` and `pki:ca:export` folder grants cover each root CA in the folder and its intermediates; `pki:cert:view`, `pki:cert:revoke` and `pki:cert:export` folder grants the certificates in a PKI certificate folder; `proxy:templates:view` and `proxy:templates:manage` folder grants the nginx templates in the folder; `acl:view` and `acl:edit` folder grants the access lists in the folder (`acl:create` takes the destination folder); `notifications:alerts:*` and `notifications:webhooks:*` folder grants the alert rules or webhooks in the folder (a rule's fired alerts and a webhook's delivery history follow it, and a rule can send only to webhooks its author can view); `ingress:groups:view` and `ingress:groups:manage` accept only node folder grants, which cover the ingress groups in the folder and its subfolders. Certificate templates are not resource-scopable, so their folders only organize the list.
- With "assign created resource permissions" enabled, the creator of a resource keeps only the per-resource scopes they already hold for it (broadly, on the destination folder or node, or through an existing grant), and always view of the created resource itself, so the grant survives a later move without adding capabilities. The destination is read from the created resource when the caller does not pass it.

## Git Integration Restrictions

Git integration scopes can be limited to one connected account and, below it, to GitLab groups and projects or GitHub owners and repositories. Qualifiers are stable provider IDs, never names or paths, so renaming or moving a group or repository never changes a grant.

| Qualifier | Grants |
|-----------|--------|
| `<scope>:<connectorId>` | Every repository of that connector. |
| `<scope>:<connectorId>/group/<groupId>` | GitLab: the group, its subgroups, and every project under them. Group ancestry comes from the GitLab API (the project's namespace and its parent groups, cached for a few minutes), so a moved project follows its new group. A parent group the connector credential cannot open is taken from the project's ancestor list; when the ancestry still cannot be read completely, the check fails with 409 `GITLAB_GROUP_ANCESTRY_UNAVAILABLE` (and an audit entry) instead of silently not matching, and lists leave such projects out. |
| `<scope>:<connectorId>/project/<projectId>` | GitLab: that project. |
| `<scope>:<connectorId>/owner/<ownerId>` | GitHub: every repository of that organization or user. |
| `<scope>:<connectorId>/repo/<repoId>` | GitHub: that repository. |

- Restrictable scopes: `integrations:git:{view,use,repo:read,repo:write}` and `integrations:gitlab:sandbox:clone`. One set of Git scopes covers every provider: the connector's provider decides which qualifier kinds count (a GitLab group or project on a GitLab connector, a GitHub owner or repository on a GitHub connector, the connector only for generic Git), and a kind the connector does not have never matches. The sandbox clone keeps its GitLab name and takes GitLab kinds only. `integrations:git:manage` is unqualified or limited to a connector: managing the connection (settings, tokens, allowlist, sync, test, delete) needs it on the connector or unqualified, and creating connectors needs it unqualified.
- An operation on a repository is allowed with the unqualified scope, the connector qualifier, any group or owner qualifier that contains the repository, or the exact project or repository qualifier. Implied view applies per qualifier: `integrations:git:repo:write:<connectorId>/project/42` also grants `integrations:git:view:<connectorId>/project/42`. Folder qualifiers do not apply to integrations.
- Every repository operation checks the repository: files, trees, branches, commits, CI pipelines, job logs and variables, webhooks, deploy tokens, registry settings, sandbox clones, and Docker or Pages build sources, in the REST API, the AI assistant and Opfield MCP alike.
- The connector's system credential is used when `integrations:git:use` covers the repository the same way; otherwise the caller's personal credential. Without either, AI Workspace users are asked to authorize a personal credential and every other caller gets a 403 naming `integrations:git:use` and the repository.
- Lists show only what the caller may view: connector lists and GitLab connector details and capabilities are open to callers with any Git scope on the connector (connectors seen only through group, owner, project or repository grants leave out their allowlist), and project and repository lists hold the projects and repositories the grants cover, decided by the same group ancestry (by ID) as the checks.
- Connecting a Docker or Pages build source to a repository, or changing its connector, repository or branch, needs `integrations:git:use` on the repository (any qualifier covering it) next to the workload's own permissions; `repo:read`, an unqualified `view`, or a personal credential are not needed, because builds run with the connector credential. The source picker lists the connectors and repositories the caller's `use` grants cover, the same check saving applies. GitLab and generic Git list every synced or allowlisted repository; GitHub lists up to 1000 of the connector's repositories (allowlisted ones, unless it takes every visible repository) and finds others with `?search=` (GitHub's search API and the exact `owner/name`); the response carries `truncated` while the list may be incomplete. Saving other source settings and manual builds (Build now, rebuild, deploying a commit) need only the workload's own permissions. Polling, webhook and deferred builds never depend on anyone's current permissions; the repositories a source can build stay limited to what its connector reaches (synced or allowlisted projects that are still accessible).
- A GitLab project outside the caller's grant answers exactly like a project that is not synced (404, no path), so project IDs cannot be probed. Writes, secrets (CI/CD variables, webhooks, deploy tokens), sandbox clones and the connector-credential decision read group ancestry and repository ownership fresh from the provider; reads may use the cached value for up to five minutes. GitHub ownership is cached by repository ID, never by path. Connector syncs and source webhook deliveries drop the cached data.
- Connector change events over the WebSocket reach only callers who may see that connector.
- The scope picker reads `GET /api/integrations/{gitlab|github}/{connectorId}/scope-targets?search=&limit=50` (groups and projects, or owners and repositories) and `GET .../scope-targets/resolve?ids=group/123,project/456` (labels for stored qualifiers; `missing` when the target no longer exists). Both need `integrations:git:view` on the connector or anything in it and return only targets the caller may view and the connector includes (its allowlist, unless it takes every visible repository); a stored qualifier the caller cannot view keeps its raw ID as the label. Picker requests are limited per account (60 a minute, then 429), and one request makes at most 60 uncached provider lookups; later targets stay unlabeled. `search` matches names and full paths (`team/sub`, `owner/repo`); a search reads a bounded number of provider pages (GitHub also uses its search API past that bound), and `truncated: { more, exact }` reports matches left out so the caller can refine the search.
- `GET .../scope-targets/lookup?kind=group&path=team/sub` (GitLab `group`/`project`, GitHub `owner`/`repo`) returns the stable qualifier of a path the caller may view (Opfield MCP: `find_git_scope_target`). Permission group saves and additional user permissions also accept `<scope>:<connectorId>/<kind>/path/<path>` and store the resolved ID qualifier; a path that does not resolve fails the save. Only IDs are stored, so a later rename never changes what a grant covers.
- API tokens and OAuth/MCP grants are bounded by the owner's current scopes per qualifier: a broader token is narrowed to the owner's qualifiers, and a token limited to a group, owner, project or repository keeps that qualifier when its owner holds the same scope (or one implying it) unqualified, on the connector, or with any group, owner, project or repository qualifier on the same connector. Containment is provider data, so every repository operation of a token or OAuth caller requires both the token's scopes and the owner's current scopes to cover the repository: a token limited to project P works when its owner holds the group containing P, and a token limited to group G whose owner holds only project P reaches P alone. Such narrow token scopes never count when the token grants permissions to users or groups.

## Retired Scope Names

The v2.11 catalog cleanup renamed, merged, or removed these scopes. Migration `0200_scope_catalog_cleanup` added the replacement to every stored grant (qualifiers are kept: `old:<suffix>` gains `new:<suffix>`) and left the retired name next to it, so an Opfield installation rolled back to 2.10 keeps working with the names it knows. Retired names grant nothing in 2.11 and are not shown by the API; when 2.11 starts after an older release has run, it repeats this conversion. Holders of `pki:ca:create:root` also received `pki:ca:edit` and `pki:ca:export`, holders of `integrations:{github,git}:view` received `:repo:read`, holders of `integrations:{github,git}:manage` received `:repo:read` and `:repo:write`, and holders of `docker:volumes:create` (broad or on a bare node ID; not folder or `node/` destinations, and not delete-only holders) received `docker:volumes:edit` with the same qualifier. For two releases Opfield still accepts the old names on input (OAuth `scope`, API token create/update, permission group create/update, user additional permissions, and OAuth authorization edits) and rewrites them the same way; a request whose scopes were all removed is rejected. Permission checks use only the current names.

| Retired | Replacement |
|---------|-------------|
| ssl:cert:revoke, ssl:cert:export | Removed (never enforced). |
| notifications:view | notifications:alerts:view, notifications:webhooks:view |
| notifications:manage | notifications:alerts:manage, notifications:webhooks:manage |
| notifications:alerts:create, :edit, :delete | notifications:alerts:manage |
| notifications:webhooks:create, :edit, :delete | notifications:webhooks:manage |
| notifications:deliveries:view | notifications:webhooks:view |
| logs:manage | Every logs:* scope. |
| docker:containers:config | Removed. Duplicate and recreate require environment and secrets; a Docker node's service address requires nodes:manage. |
| nodes:config:edit | nodes:manage |
| pki:ca:view:root, pki:ca:view:intermediate | pki:ca:view |
| integrations:gitlab:sync, :github:sync, :git:sync | integrations:<provider>:manage |
| integrations:gitlab:system, :github:system, :git:system | integrations:<provider>:use |
| integrations:gitlab:projects:view | integrations:gitlab:view (listing synced projects is connector metadata) |
| integrations:gitlab:ci:view, :variables:view | integrations:gitlab:repo:read (repository files, CI pipelines and job logs, and CI/CD variable keys) |
| integrations:gitlab:ci:edit, :variables:edit, :variables:delete, :webhooks:manage, :registry:manage | integrations:gitlab:repo:write |
| proxy:raw:toggle | Removed; toggling raw mode requires proxy:advanced (proxy:raw:write before v2.14). |
| proxy:advanced:bypass, proxy:raw:bypass | proxy:unrestricted |
| proxy:templates:create, :edit, :delete | proxy:templates:manage |
| docker:containers:folders:manage | docker:folders:manage |

Some v2.11 replacements were merged again in v2.14 (below); old names resolve to the current ones, for example `integrations:gitlab:ci:edit` becomes `integrations:git:repo:write`.

### v2.14 merge

The v2.14 catalog merges scopes that always went together. Migration `0294_scope_catalog_merge` adds the replacement to every stored grant the same way (permission groups, additional user permissions, API tokens, OAuth authorizations and their codes, refresh and access tokens; qualifiers are kept) and leaves the old name next to it, so an installation rolled back to 2.13 keeps working. OAuth/MCP clients are the exception for twelve names whose replacement needs explicit consent while the old name did not (`nodes:rename`, `nodes:lock`, `nodes:firewall:manage` and `nodes:folders:manage` → `nodes:manage`; `admin:users:folders:manage` → `admin:users`; `admin:groups:folders:manage` → `admin:groups`; `proxy:folders:manage` → `proxy:edit`; `proxy:templates:folders:manage` → `proxy:templates:manage`; `pages:folders:manage` → `pages:edit`; `ssl:cert:folders:manage` → `ssl:cert:issue`; `notifications:webhooks:folders:manage` → `notifications:webhooks:manage`; `logs:tokens:delete` → `logs:tokens:manage`): their tokens keep the old name, which grants nothing, and the client has to be authorized again to get the replacement. The same holds for `integrations:gitlab:manage` and `integrations:github:manage` granted without a qualifier; granted on a connector, group, owner or repository they become `integrations:git:manage` with the same qualifier. A refused OAuth request says so; a grant left holding only such names stays valid, and its refresh and the MCP connection are refused with the same hint, so the client asks for consent again. Pending AI tool calls and sandbox jobs have their required scopes rewritten. Old names are accepted on input and rewritten; permission checks use only the current names. The v2.11 companion grants (for example `pki:ca:create:root` adding `pki:ca:edit`) are no longer added to new tokens and grants.

| Retired | Replacement |
|---------|-------------|
| storage:credentials:use | storage:objects:write |
| <section>:folders:manage (domains, proxy, pages, ssl:cert, acl, nodes, apps, databases, storage, admin:users, admin:groups, pki:ca, pki:templates, proxy:templates, notifications:alerts, notifications:webhooks, logs:environments, logs:schemas) | The section's edit scope: `domains:edit`, `proxy:edit`, `pages:edit`, `ssl:cert:issue`, `acl:edit`, `nodes:manage`, `apps:edit`, `databases:edit`, `storage:edit`, `admin:users`, `admin:groups`, `pki:ca:edit`, `pki:templates:edit`, `proxy:templates:manage`, `notifications:alerts:manage`, `notifications:webhooks:manage`, `logs:environments:edit`, `logs:schemas:edit` |
| pki:templates:delete, domains:delete, acl:delete, docker:networks:delete, docker:registries:delete, logs:environments:delete, logs:schemas:delete | The matching `:edit` |
| pki:cert:deploy | pki:cert:view |
| proxy:raw:write | proxy:advanced |
| pages:deployments:manage, pages:tags:manage | pages:deploy |
| pages:tokens:manage | pages:edit |
| nodes:rename, nodes:lock, nodes:firewall:manage | nodes:manage |
| nodes:firewall:view | nodes:details |
| nodes:backups:execute | Removed; whoever manages a database's backups picks the node that runs them. |
| integrations:cloudflare:sync | integrations:cloudflare:view |
| hosting:resources:power, :resize, :recover | hosting:resources:manage |
| hosting:snapshots:create, :delete, :folders:manage | hosting:snapshots:manage |
| housekeeping:run, housekeeping:configure | housekeeping:manage |
| ai:skills:manage, ai:sandbox:manage | feat:ai:configure |
| ai:sandbox:tier:medium | ai:sandbox:use |
| inference:models:manage | inference:providers:manage |
| docker:containers:export | docker:containers:files:read |
| docker:volumes:export | docker:volumes:files:read |
| docker:containers:migrate | docker:containers:manage |
| docker:tasks, docker:tasks:manage | Removed; a Docker task is shown and cancelled through what it acts on (`docker:containers:view` / `:manage`, image pulls `docker:images:view` / `:pull`). |
| logs:tokens:view | logs:environments:view |
| logs:tokens:create, logs:tokens:delete | logs:tokens:manage |
| status-page:incidents:create, :update, :resolve, :delete | status-page:incidents:manage |
| integrations:gitlab:{view,manage,use,repo:read,repo:write}, integrations:github:{view,manage,use,repo:read,repo:write} | integrations:git:{view,manage,use,repo:read,repo:write} (`integrations:gitlab:sandbox:clone` stays) |

Legacy global nginx management routes under `/api/monitoring/nginx/*` are no longer exposed. Node-specific nginx monitoring, config, and logs remain governed by node scopes.

## Scope List

| Scope | Resource-scopable |
|-------|-------------------|
| `storage:view` | Resource-scopable storage or backup permission. |
| `storage:create` | Create storage in permitted folders or nodes. |
| `storage:edit` | Resource-scopable storage or backup permission. Also manages storage folders (replaces `storage:folders:manage`). |
| `storage:delete` | Resource-scopable storage or backup permission. |
| `storage:credentials:reveal` | Resource-scopable storage or backup permission. |
| `storage:iam` | Resource-scopable storage or backup permission. Creates and removes scoped IAM keys and moves workload links between clusters; implies `storage:bind`. |
| `storage:objects:read` | Resource-scopable storage or backup permission. |
| `storage:objects:write` | Resource-scopable storage or backup permission. Also lets backups and the internal registry use the cluster's saved credentials without revealing them (replaces `storage:credentials:use`); reads such as restore and copy sources need `storage:objects:read`. |
| `storage:objects:admin` | Resource-scopable storage or backup permission. |
| `storage:bind` | Resource-scopable storage permission. Creates and deletes managed-storage workload links without issuing access keys; the target workload also needs its environment and secrets scopes. |
| `databases:backups:view` | Resource-scopable storage or backup permission. |
| `databases:backups:manage` | Resource-scopable storage or backup permission. |
| `databases:backups:run` | Resource-scopable storage or backup permission. |
| `databases:backups:restore` | Resource-scopable storage or backup permission. |
| `pki:ca:view` | Yes. View certificate authorities; restrictable to CA ID. Replaces `pki:ca:view:root` and `pki:ca:view:intermediate`. |
| `pki:ca:create:root` |  |
| `pki:ca:create:intermediate` | Yes |
| `pki:ca:edit` | Yes. Edit CA settings (CRL and CA issuer URLs, maximum validity) and the OCSP responder; restrictable to CA ID. Also manages CA folders (replaces `pki:ca:folders:manage`). |
| `pki:ca:export` | Yes. Export a CA private key; restrictable to CA ID. Requires manual OAuth approval. |
| `pki:ca:revoke:root` |  |
| `pki:ca:revoke:intermediate` |  |
| `pki:cert:view` | Yes. Also links an internal certificate to Routes and SSL (replaces `pki:cert:deploy`); the link also needs the Route or SSL edit. The private key is never handed out. |
| `pki:cert:issue` | Yes |
| `pki:cert:revoke` | Yes |
| `pki:cert:export` | Yes |
| `pki:cert:folders:manage` | Manage PKI certificate folders. Moving a certificate also needs `pki:cert:issue` on its issuing CA. |
| `pki:templates:view` |  |
| `pki:templates:create` |  |
| `pki:templates:edit` | Also manages certificate template folders (replaces `pki:templates:folders:manage`). Also deletes (replaces `pki:templates:delete`). |
| `domains:view` | Yes. With `ssl:cert:issue` on the destination, also issues an ACME certificate for that domain. |
| `domains:create` |  |
| `domains:edit` | Also manages domain folders (replaces `domains:folders:manage`). Also deletes (replaces `domains:delete`). |
| `proxy:view` | Yes |
| `proxy:create` | Yes |
| `proxy:edit` | Yes. Also manages Route folders (replaces `proxy:folders:manage`). |
| `proxy:delete` | Yes |
| `proxy:raw:read` | Yes |
| `proxy:advanced` | Yes. Advanced nginx snippets and raw server config for Routes, including toggling raw mode (replaces `proxy:raw:write`). |
| `proxy:unrestricted` | Yes. Apply unrestricted advanced nginx snippets and raw configs that bypass dangerous-directive validation. Replaces `proxy:advanced:bypass` and `proxy:raw:bypass`. |
| `proxy:maintenance:bypass` | Yes |
| `pages:view` | Yes |
| `pages:create` |  |
| `pages:edit` | Yes. Change Page Project settings, manage its deploy tokens (replaces `pages:tokens:manage`), and manage Page Project folders (replaces `pages:folders:manage`). |
| `pages:delete` | Yes |
| `pages:deploy` | Yes. Upload, activate, roll back and tag Deployments (replaces `pages:deployments:manage` and `pages:tags:manage`). |
| `pages:settings:view` |  |
| `pages:settings:edit` |  |
| `proxy:templates:view` | Yes |
| `proxy:templates:manage` | Yes. Create, edit, and delete nginx templates, including template content. Replaces `proxy:templates:create`, `:edit`, and `:delete`. Also manages nginx template folders (replaces `proxy:templates:folders:manage`). |
| `ssl:cert:view` | Yes |
| `ssl:cert:issue` | Create certificates (ACME, upload, PKI link) in permitted folders. Also renews existing certificates (implies `ssl:cert:renew`, never `ssl:cert:view`). Also manages SSL certificate folders (replaces `ssl:cert:folders:manage`). |
| `ssl:cert:renew` | Yes. Renew or reissue an existing certificate, complete its DNS-01 verification, cancel a pending ACME order, and set automatic renewal. |
| `ssl:cert:delete` | Yes |
| `acl:view` | Yes |
| `acl:create` |  |
| `acl:edit` | Yes. Also manages access list folders (replaces `acl:folders:manage`). Also deletes (replaces `acl:delete`). |
| `nodes:details` | Yes. Also reads node firewall rules (replaces `nodes:firewall:view`). |
| `nodes:create` |  |
| `nodes:delete` | Yes |
| `nodes:manage` | Yes. General node control: rename, lock, firewall rules, global nginx config, Docker secure runtime install, the service addresses of Docker, Nginx, database, and storage nodes, and node folders. Hosted VM power, resize and snapshot restore need it on the bound node next to the hosting scope. Replaces `nodes:config:edit`, `nodes:rename`, `nodes:lock`, `nodes:firewall:manage` and `nodes:folders:manage`. |
| `nodes:config:view` | Yes |
| `nodes:logs` | Yes |
| `nodes:console` | Yes |
| `nodes:files:read` | Yes |
| `nodes:files:write` | Yes |
| `ingress:groups:view` | Node folders only (`folder/<nodeFolderId>`). View ingress groups and place routes and domains on them; node permissions do not reveal them. |
| `ingress:groups:manage` | Node folders only (`folder/<nodeFolderId>`). Create, change, and delete ingress groups and their members; implies `ingress:groups:view`. Adding a member also needs `nodes:manage` on that node. |
| `apps:view` | Yes: `<appId>`, `env/<envId>` or `folder/<id>` (an Apps list folder and its subfolders). View apps, their environments, overview and activity; members still need their own view scopes. |
| `apps:create` | Yes: `folder/<id>`, the Apps list folder the app is created in. |
| `apps:edit` | Yes: `<appId>`. Rename the app, add, rename and delete environments, move the Production marker. Also manages app folders (replaces `apps:folders:manage`). |
| `apps:delete` | Yes: `<appId>`. Delete the app; members keep running and leave the app. |
| `apps:env:manage` | Yes: `<appId>` or `env/<envId>`. Environment variables and secrets, allowed nodes, environment maintenance and access codes, moving resources in or out (with the resource's own edit scope). |
| `apps:promote` | Yes: `<appId>` or `env/<envId>` (the target environment). |
| `apps:operate` | Yes: `<appId>` or `env/<envId>`. Shutdown, start and isolation; the app maintenance override needs it on the app. |
| `admin:users` | Also manages user folders (replaces `admin:users:folders:manage`). |
| `admin:users:impersonate` |  |
| `admin:groups` | Also manages permission group folders (replaces `admin:groups:folders:manage`). |
| `admin:audit` |  |
| `audit:siem:view` |  |
| `audit:siem:manage` |  |
| `admin:system` |  |
| `admin:details:certificates` |  |
| `admin:update` |  |
| `admin:alerts` |  |
| `settings:opfield:view` |  |
| `settings:opfield:edit` |  |
| `integrations:gitlab:sandbox:clone` | Clone a GitLab repository into the AI sandbox. Keeps its GitLab name; restrictable to a connector, GitLab group, or project. Implies `integrations:git:view` with the same qualifier. |
| `integrations:git:view` | View Git connectors of every provider (GitLab, GitHub, generic Git) and list their projects and repositories. Replaces `integrations:gitlab:view` and `integrations:github:view`. Restrictable to a connector and, by its provider, to GitLab groups and projects or GitHub owners and repositories. |
| `integrations:git:manage` | Create, configure, test, and synchronize Git connectors of every provider. Replaces `integrations:gitlab:manage` and `integrations:github:manage`. Restrictable to a connector. |
| `integrations:git:use` | Use a Git connector's system credential; connect Docker and Pages build sources to a repository. Replaces `integrations:gitlab:use`, `integrations:github:use` and `integrations:git:system`. Restrictable like `integrations:git:view`. |
| `integrations:git:repo:read` | Read repository content: files, trees, branches, CI pipelines and job logs, CI/CD variable keys. Replaces `integrations:gitlab:repo:read` and `integrations:github:repo:read`. Restrictable like `integrations:git:view`. |
| `integrations:git:repo:write` | Write repository content: files, branches, CI configuration, CI/CD variables, webhooks, deploy tokens, registry settings, GitHub Actions secrets and variables. Replaces `integrations:gitlab:repo:write` and `integrations:github:repo:write`. Restrictable like `integrations:git:view`. |
| `integrations:ssh:view` |  |
| `integrations:ssh:manage` |  |
| `integrations:ssh:use` |  |
| `integrations:cloudflare:view` | View Cloudflare connectors and resync them (replaces `integrations:cloudflare:sync`). |
| `integrations:cloudflare:manage` |  |
| `integrations:hosting:view` | View hosting accounts; restrictable to connector ID. |
| `integrations:hosting:manage` | Configure and synchronize hosting accounts; restrictable to connector ID. |
| `hosting:resources:view` | View provider inventory; restrictable to connector ID. |
| `hosting:resources:create` | Create hosted nodes; restrictable to connector ID. Also requires `nodes:create`. |
| `hosting:resources:manage` | Yes. Power, resize and recover hosted VMs (replaces `hosting:resources:power`, `:resize` and `:recover`); restrictable to a VM, account, provider or node. |
| `hosting:snapshots:view` | View VM snapshots and folders; restrictable to resource ID. Snapshot mutation permissions imply view only for the same resource. Also requires VM inventory and bound-node details access. |
| `hosting:snapshots:manage` | Yes. Create and delete VM snapshots and manage snapshot folders (replaces `hosting:snapshots:create`, `:delete` and `:folders:manage`); restrictable to a VM or node. Implies the VM's snapshot view. |
| `hosting:snapshots:restore` | Restore a VM snapshot, replacing disk data; restrictable to resource ID. Proxmox handles stopping a running VM during rollback; Opfield requests restart if it was running immediately before dispatch. Other providers currently require a stopped VM. |
| `hosting:resources:delete` | Destroy a hosted VM or cancel a HOSTKEY rental; restrictable to resource ID. |
| `hosting:billing:view` | Read account finances; restrictable to connector ID. Never implied by node access. |
| `housekeeping:view` |  |
| `housekeeping:manage` | Run and configure housekeeping (replaces `housekeeping:run` and `housekeeping:configure`). |
| `diagnostics:view` | Opfield's own state and its 48-hour minute history: host CPU, memory and disk, the backend process, its Postgres and Redis, the stack containers, background jobs and API latency. Granted to the built-in admin groups. |
| `diagnostics:logs` | Read the logs of Opfield's own containers (app, Postgres, Redis, relay, registry, update runs). Implies `diagnostics:view`. Granted to the built-in admin groups; not to demo-admin. |
| `license:view` |  |
| `license:manage` |  |
| `ai:workspace:use` | Use AI Workspace. Granted to the built-in viewer group and above. |
| `feat:ai:use` | Use Opfield Inference, view personal usage, and create or revoke personal inference tokens. |
| `feat:ai:configure` | Configure the AI Workspace, shared AI skills, and the AI sandbox runner (replaces `ai:skills:manage` and `ai:sandbox:manage`). |
| `ai:sandbox:use` | Use the AI sandbox runner, including the medium tier (replaces `ai:sandbox:tier:medium`). |
| `ai:sandbox:tier:high` |  |
| `mcp:use` |  |
| `inference:providers:view` |  |
| `inference:providers:manage` | Manage Opfield Inference providers and models (replaces `inference:models:manage`). |
| `inference:limits:manage` |  |
| `inference:usage:view` |  |
| `docker:containers:view` | Yes. Also shows the Docker tasks of the containers it covers; image pull tasks show with `docker:images:view` and are cancelled with `docker:images:pull` (replaces `docker:tasks` and `docker:tasks:manage`). |
| `docker:containers:create` | Yes |
| `docker:containers:edit` | Yes |
| `docker:containers:manage` | Yes. Start, stop, restart and deploy containers and deployments, move them and their data to another Docker node (replaces `docker:containers:migrate`; the target node also needs `docker:containers:create`), and see and cancel their Docker tasks. |
| `docker:containers:environment` | Yes |
| `docker:containers:link` | Yes. Lets other workloads reach one port of this container or deployment through a container link; the consumer side needs `docker:containers:edit` (Compose: `docker:compose:manage`). |
| `docker:containers:delete` | Yes |
| `docker:containers:console` | Yes |
| `docker:containers:files:read` | Yes. Browse and read container files, and export a container as a portable archive (replaces `docker:containers:export`). |
| `docker:containers:files:write` | Yes |
| `docker:containers:secrets` | Yes |
| `docker:containers:webhooks` | Yes |
| `docker:containers:mounts` | Yes |
| `docker:availability:manage` | Yes. Folder grants resolve through the granted container or Compose folder. |
| `docker:folders:manage` | Manage folders for Docker containers, deployments, Compose projects, networks, volumes, and images. Replaces `docker:containers:folders:manage`. |
| `docker:compose:view` | Yes |
| `docker:compose:create` | Yes |
| `docker:compose:manage` | Yes |
| `docker:compose:delete` | Yes |
| `docker:images:view` | Yes |
| `docker:images:pull` | Yes |
| `docker:images:delete` | Yes |
| `docker:volumes:view` | Yes |
| `docker:volumes:create` | Yes |
| `docker:volumes:edit` | Yes. Rename, relabel, resize, and adopt one volume; restrictable to node, volume, or folder. |
| `docker:volumes:delete` | Yes |
| `docker:volumes:files:read` | Yes. Read volume files, and export a volume as a portable archive (replaces `docker:volumes:export`). |
| `docker:volumes:files:write` | Yes |
| `docker:networks:view` | Yes |
| `docker:networks:create` | Yes |
| `docker:networks:edit` | Yes. Also deletes (replaces `docker:networks:delete`). |
| `docker:registries:view` |  |
| `docker:registries:create` |  |
| `docker:registries:edit` | Also deletes (replaces `docker:registries:delete`). |
| `docker:registries:internal:pull` | Legacy, repository-scopable. Lets the holder's API tokens pull these repositories without workload access; see Internal Registry Access. |
| `docker:registries:internal:push` | Legacy, repository-scopable. Lets the holder's API tokens push to these repositories without workload access; see Internal Registry Access. |
| `databases:view` | Yes |
| `databases:create` |  |
| `databases:edit` | Yes. Also manages database folders (replaces `databases:folders:manage`). |
| `databases:delete` | Yes |
| `databases:query:read` | Yes |
| `databases:query:write` | Yes |
| `databases:query:admin` | Yes |
| `databases:credentials:reveal` | Yes |
| `databases:bind` | Yes. Links and unlinks workloads to a managed database without changing the database; implied by `databases:edit`. The target workload also needs its environment and secrets scopes (`docker:compose:manage` for a Compose service). |
| `notifications:alerts:view` | Yes. View alert rules and the alerts they fired. |
| `notifications:alerts:manage` | Yes. Create, edit, and delete alert rules; on a folder it also creates there. Also manages alert rule folders (replaces `notifications:alerts:folders:manage`). |
| `notifications:webhooks:view` | Yes. View notification webhooks and their delivery history. |
| `notifications:webhooks:manage` | Yes. Create, edit, test, and delete notification webhooks; on a folder it also creates there. Also manages webhook folders (replaces `notifications:webhooks:folders:manage`). |
| `logs:environments:view` | Yes. Also lists the environment's ingest tokens (replaces `logs:tokens:view`). |
| `logs:environments:create` |  |
| `logs:environments:edit` | Yes. Also manages logging environment folders (replaces `logs:environments:folders:manage`). Also deletes (replaces `logs:environments:delete`). |
| `logs:tokens:manage` | Yes. Mint and revoke logging ingest tokens of an environment (replaces `logs:tokens:create` and `logs:tokens:delete`); restrictable to an environment or an environment folder. |
| `logs:schemas:view` | Yes |
| `logs:schemas:create` |  |
| `logs:schemas:edit` | Yes. Also manages logging schema folders (replaces `logs:schemas:folders:manage`). Also deletes (replaces `logs:schemas:delete`). |
| `logs:read` | Yes |
| `status-page:view` |  |
| `status-page:manage` |  |
| `status-page:incidents:manage` | Create, update, resolve and delete status page incidents (replaces the four `status-page:incidents:*` scopes). |
## Internal Registry Access

External Docker clients (`docker login` to the internal registry, Starter+ external access) authenticate with an Opfield API token. Registry access is a property of the token, chosen when it is created or edited: none, pull, or pull and push, each for every repository or for listed repository names (exact match, `team/app` does not cover `team/app-two` or `team`). A token may carry registry access without any scope.

- Pull or push of every repository needs the owner's broad (unqualified) `docker:containers:view`, `docker:compose:view` or `docker:images:view` for pull, and `docker:containers:edit`, `docker:containers:manage` or `docker:compose:manage` for push. An owner whose grants are limited to a node, folder or workload lists the repositories instead.
- A listed repository needs view (pull) or edit/manage (push) on a container, deployment or Compose project that is built into or runs an image of that repository, or the legacy `docker:registries:internal:pull` / `:push` scope for it. A repository that no workload uses yet is covered only by the broad scopes or the legacy scope.
- Every token request at `/api/docker/registry/token` (each `docker login`) checks the token's access and the owner's current permissions by these rules, tokens created earlier included, so a demoted owner's tokens lose push (or everything) at once.
- API: `registryAccess` on `POST /api/tokens` and `PATCH /api/tokens/{id}`, for example `{ "pull": "all", "push": ["team/app"] }`; an absent action is not granted and `{}` removes the access.

Compatibility: tokens created before this carry `docker:registries:internal:pull` / `:push` (with or without a repository) in their scopes; Opfield reads them as the token's registry access and shows them that way. Requests that still send these names in `scopes` get the same registry access. The two scopes remain in the catalog only as legacy user grants: a holder may give tokens access to the repositories the grant covers even without workload access. Built-in groups no longer include them.

## API Token Delegation

API tokens and OAuth grants (for both the Opfield API and Opfield MCP resources) can carry every scope a user can hold, so programmatic clients and MCP agents can do everything a user can do with Opfield resources: node enrollment and configuration, raw nginx config, users and permission groups, Opfield settings, integrations, hosting resources, inference administration, relay control, and updates. Only browser- or identity-bound capabilities are excluded. They cannot be granted:

| Scope | Reason |
|-------|--------|
| `ai:workspace:use` | User-only AI Workspace chat access. |
| `feat:ai:configure` | User-only AI Workspace configuration, shared AI skills, and AI sandbox runner management. |
| `ai:sandbox:use` | User-only AI sandbox runner access, including the medium tier. |
| `ai:sandbox:tier:high` | User-only AI sandbox runner tier access. |
| `mcp:use` | User-account capability gate for remote MCP. |
| `admin:users:impersonate` | Impersonation replaces the caller's browser session with another user's session. |
| `integrations:gitlab:sandbox:clone` | Clones repositories into the AI sandbox working copy and also requires `ai:sandbox:use`. |

`mcp:use` is not a token scope. It gates whether the owning user account may use the MCP endpoint at all. MCP tokens use ordinary delegated Opfield scopes such as `nodes:details`, `proxy:view`, or `docker:containers:view` to determine which MCP tools and resources are available.

Opfield MCP delegates the same scopes as API tokens, including GitLab, GitHub, generic Git, Cloudflare, hosting, and external SSH connector administration and operations. Managed DNS access uses the ordinary `domains:*` scopes.

Some operations stay browser-only regardless of scopes because they are bound to the caller's identity or browser: sign-in, password, MFA, passkeys, the caller's own sessions and preferences, starting impersonation, OAuth consent, creating or editing API tokens and OAuth authorizations (a token must not mint Opfield credentials), per-user Git credentials, AI Workspace chat, UI bootstrap, and the post-setup onboarding checklist. Opfield settings, user/group administration, node config, raw nginx config, hosting, inference administration and personal `opfi_` inference keys (with `feat:ai:use` on the token), relay control, and updates accept API and OAuth tokens.

Account-level baseline scopes that gate a whole route family (for example `feat:ai:use` in front of inference administration) are evaluated against the token owner's live permissions for bearer callers; the token still needs the route's own delegated scope. Personal inference key management requires `feat:ai:use` on the token itself.

Git providers (GitLab, GitHub, generic Git) share one set of scopes: `integrations:git:view` lists connectors and their projects and repositories, `integrations:git:manage` configures, tests, and synchronizes them, `integrations:git:use` uses the connector's system credential, and `integrations:git:repo:read` / `:repo:write` read or write repository content (files, CI, secrets, webhooks, registry). Each can be limited to a connector and, by the connector's provider, to GitLab groups/projects or GitHub owners/repositories (see Git Integration Restrictions); tokens and MCP grants carry those qualifiers too. `:repo:read` includes CI job logs and CI/CD variable keys (never values); GitHub Actions variable values are secrets, so reading them needs `integrations:git:repo:write`. `integrations:cloudflare:view` lets API and OAuth tokens resync a Cloudflare connector without holding `integrations:cloudflare:manage`. External SSH has no sync scope: its connection re-test authenticates with the stored credential and stays under `integrations:ssh:manage`.

## OAuth Manual Approval Scopes

OAuth consent leaves high-risk scopes unchecked by default. The user must explicitly select them in the consent UI. Authorizations granted before a scope joined this list keep it; the list applies to new consents. Resource-scoped variants are covered by their base scope, for example `pki:cert:export:<certificateId>` is treated as `pki:cert:export`.

| Scope | Risk |
|-------|------|
| `storage:credentials:reveal` | Reveals storage credentials. |
| `storage:iam` | Issues and revokes credentials |
| `databases:backups:restore` | Restores database contents into an authorized target. |
| `pki:ca:create:root` | Can create trust anchors. |
| `pki:ca:create:intermediate` | Can create subordinate CAs. |
| `pki:ca:export` | Can export CA private keys. |
| `pki:ca:revoke:root` | Can revoke or delete root CAs. |
| `pki:ca:revoke:intermediate` | Can revoke or delete intermediate CAs. |
| `pki:cert:export` | Can export certificates with private key material. |
| `pki:cert:issue` | Can issue certificates under internal CAs. |
| `ssl:cert:issue` | Can upload/provision certificates and private keys. |
| `ssl:cert:delete` | Can remove deployed SSL certificates. |
| `proxy:edit` | Can change where existing routes send traffic and how they answer. |
| `proxy:advanced` | Can write advanced nginx snippets and raw nginx server config for routes. |
| `proxy:unrestricted` | Can apply unrestricted advanced nginx snippets and raw configs that bypass dangerous-directive validation. |
| `proxy:templates:manage` | Can write nginx template content, which is raw nginx configuration. |
| `pages:delete` | Can delete Page Projects after their dependencies and retained Deployments are removed. |
| `pages:edit` | Can create and revoke Project deploy credentials and change Project settings. |
| `pages:settings:edit` | Can configure or migrate the public wildcard Pages profile. |
| `nodes:create` | Can add nodes and receive their enrollment install commands. |
| `nodes:manage` | Can replace a node's global nginx config, install the Docker secure runtime, change a node's service addresses, change node firewall rules, and (with the hosting scope) power, resize, or restore hosted VMs. |
| `nodes:console` | Can open an interactive shell on nodes. |
| `nodes:files:read` | Can read files from managed node filesystems. |
| `nodes:files:write` | Can create, modify, move, or delete files on managed nodes. |
| `docker:containers:create` | Can create containers and deployments on Docker nodes. |
| `docker:containers:edit` | Can change the configuration of existing containers and deployments. |
| `docker:containers:manage` | Can control containers and deployments and move them and their data between Docker nodes. |
| `docker:containers:console` | Can open an interactive console in containers. |
| `docker:containers:files:read` | Can browse and read container filesystem contents and export a container as a portable Opfield archive. |
| `docker:containers:files:write` | Can create, modify, move, or delete container filesystem contents. |
| `docker:containers:secrets` | Can reveal and manage encrypted container/deployment secrets. Implies `docker:containers:environment`. |
| `docker:containers:mounts` | Can change or remove legacy host bind mounts of containers/deployments and give such workloads a new image. New host bind mounts are prohibited; managed volumes are attached with `docker:volumes:view` on each volume instead. |
| `docker:volumes:files:read` | Can read files from Docker volumes and export a volume as a portable archive. |
| `docker:volumes:files:write` | Can create, modify, move, or delete files in Docker volumes. |
| `databases:query:read` | Can read data from database resources. |
| `databases:query:write` | Can modify data in database resources. |
| `databases:query:admin` | Can run administrative database commands. |
| `databases:credentials:reveal` | Can reveal stored database credentials and connection strings. This does not reveal a binding's injected application secret by default. |
| `integrations:gitlab:sandbox:clone` | Can clone connected GitLab repositories into AI sandboxes. |
| `integrations:git:manage` | Can create, reconfigure and remove Git connectors (GitLab, GitHub, generic Git) and their credentials. |
| `integrations:git:use` | Can use Git connector system credentials. |
| `integrations:git:repo:read` | Can read repository contents, CI job logs and CI/CD variable keys through connected Git providers. |
| `integrations:git:repo:write` | Can modify repositories, CI configuration, CI/CD variables, webhooks, registry state, and GitHub secrets and Actions variables through connected Git providers. |
| `integrations:ssh:manage` | Can create, reconfigure and remove external SSH connectors and their credentials. |
| `integrations:ssh:use` | Can run commands on hosts behind external SSH connectors. |
| `integrations:cloudflare:manage` | Can create, reconfigure and remove Cloudflare connectors and their credentials. |
| `integrations:hosting:manage` | Can create, reconfigure, and read secrets of hosting provider connectors. |
| `hosting:resources:create` | Can order paid VMs and install nodes on them. |
| `hosting:resources:delete` | Can destroy VMs or cancel rentals. |
| `hosting:snapshots:restore` | Can roll a VM back to a snapshot. |
| `logs:tokens:manage` | Can mint and revoke logging ingest tokens. |
| `notifications:webhooks:manage` | Can send notification events to any webhook URL. |
| `feat:ai:use` | Can use Opfield Inference and mint or revoke the user's `opfi_` inference keys. |
| `admin:audit` | Can read audit history. |
| `audit:siem:manage` | Can configure authenticated SIEM endpoints and replay failed audit exports. |
| `admin:details:certificates` | Can view internal system PKI and SSL certificates. |
| `diagnostics:logs` | Can read Opfield's own logs, including error stacks. |
| `admin:update` | Can check for and apply Opfield/daemon updates. |
| `admin:system` | Protected system administration: deleted-user restore, MFA reset, relay control, configuration export, and changing the identity-trust settings: SMTP and the email transport, the OIDC provider, the public URL, relaxing OIDC verified-email enforcement, OIDC user auto-creation and its default group, the sign-in methods, the MFA grace period, the absolute session lifetime, client IP trust (Settings > Network) and the outbound webhook policy. Resubmitting their current values needs only `settings:opfield:edit`. |
| `admin:users` | Can create, reconfigure, block, and delete users and revoke their sessions. |
| `admin:groups` | Can create and change permission groups and their scopes. |
| `settings:opfield:edit` | Can change authentication and control-plane settings; the identity-trust settings listed under `admin:system` also need `admin:system`. |
| `storage:bind` | Gives a workload its own key to the managed storage cluster. |
