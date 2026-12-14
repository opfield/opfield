export const PERMISSIONS_DOC = `# Permissions & Scopes

Opfield uses a scope-based permission system with nested group inheritance. Each user belongs to a permission group and may also have additional user-specific scopes. Effective permissions are the union of inherited group scopes and these additive user scopes. Groups can inherit from parent groups, forming a hierarchy.

## All Scopes

### PKI: Certificate Authorities
| Scope | Description |
|-------|-------------|
| pki:ca:view | List and view root and intermediate CAs (resource-scopable) |
| pki:ca:create:root | Create root CAs |
| pki:ca:create:intermediate | Create intermediate CAs (resource-scopable) |
| pki:ca:edit | Update CA settings and the OCSP responder (resource-scopable). Also: manage internal CA folders and the placement of root CAs (intermediates follow their root) |
| pki:ca:export | Export a CA private key as PKCS#12 (resource-scopable) |
| pki:ca:revoke:root | Revoke root CAs |
| pki:ca:revoke:intermediate | Revoke intermediate CAs |

### PKI: Certificates
| Scope | Description |
|-------|-------------|
| pki:cert:view | List PKI certificates and view their details. Also attaches a TLS server certificate to a route or links it into the SSL store (link_internal_cert, also needs ssl:cert:issue); nginx uses the private key, the caller never receives it. Resource-scopable by certificate or issuing CA; implied by pki:cert:export |
| pki:cert:issue | Issue certificates from a CA (resource-scopable) |
| pki:cert:revoke | Revoke certificates |
| pki:cert:export | Download certificate files and private keys |
| pki:cert:folders:manage | Manage internal PKI certificate folders and placement |

### PKI: Certificate Templates
| Scope | Description |
|-------|-------------|
| pki:templates:view | List certificate templates and view their details |
| pki:templates:create | Create templates |
| pki:templates:edit | Edit templates. Also: delete templates; manage certificate template folders and placement of custom templates |

### Ingress Routes
| Scope | Description |
|-------|-------------|
| proxy:view | List routes and view their details (resource-scopable) |
| proxy:create | Create routes (resource-scopable) |
| proxy:edit | Update routes (resource-scopable). Also: manage route folders and folder placement |
| proxy:delete | Delete routes (resource-scopable) |
| proxy:raw:read | View raw nginx config (resource-scopable) |
| proxy:advanced | Edit advanced nginx snippets (resource-scopable). Also: write raw nginx config and enable/disable raw config mode |
| proxy:unrestricted | Bypass the dangerous advanced snippet and raw directive restrictions (resource-scopable) |
| proxy:maintenance:bypass | Create temporary browser access codes for routes in maintenance; implies nothing else (resource-scopable) |
| proxy:templates:view | List and view nginx proxy templates (resource-scopable) |
| proxy:templates:manage | Create, edit, test, clone, and delete nginx proxy templates (resource-scopable). Also: manage nginx template folders and placement of custom templates |

### Pages
| Scope | Description |
|-------|-------------|
| pages:view | View Page Projects, Deployments, Tags, previews, and usage (resource-scopable by Project) |
| pages:create | Create Page Projects (accepts folder/ and node/ destinations) |
| pages:edit | Rename Page Projects, edit retention, quota, and preview settings, rotate preview links, create, restrict, and revoke Project deploy tokens, and manage Page Project folders; moving a Project also needs pages:edit on it (resource-scopable) |
| pages:delete | Delete Page Projects after their dependencies and retained Deployments are removed (resource-scopable) |
| pages:deploy | Create and upload Deployments and start Git-source builds (resource-scopable). Also: pin, unpin, clean up, and delete eligible Deployments; create, move, and delete Tags |
| pages:settings:view | View the wildcard Pages profile and storage defaults |
| pages:settings:edit | Configure and migrate the wildcard Pages profile and storage defaults |

Every resource-qualified Pages scope uses the Page Project ID, including Deployment, Tag, and deploy-token operations.

### SSL Certificates
| Scope | Description |
|-------|-------------|
| ssl:cert:view | List SSL certificates and view their details (resource-scopable) |
| ssl:cert:issue | Request ACME / upload / link internal certs in the destination folder; also renews (implies ssl:cert:renew, not ssl:cert:view). Also: manage SSL certificate folders and placement |
| ssl:cert:renew | Renew or reissue a certificate, verify its DNS-01 challenge, cancel a pending ACME order, set auto-renew (resource-scopable) |
| ssl:cert:delete | Delete SSL certificates (resource-scopable) |

### Domains
| Scope | Description |
|-------|-------------|
| domains:view | List and view managed domains; with ssl:cert:issue on the destination, issue an ACME certificate for the domain (resource-scopable) |
| domains:create | Register domains |
| domains:edit | Edit/check managed domains (resource-scopable). Also: delete managed domains; manage domain folders and placement |

### Access Control Lists
| Scope | Description |
|-------|-------------|
| acl:view | List access lists and view their details (resource-scopable: a list or an access list folder) |
| acl:create | Create access lists (broadly or in an access list folder) |
| acl:edit | Edit access lists (resource-scopable). Also: delete access lists; manage access list folders and placement of access lists |

### Nodes
| Scope | Description |
|-------|-------------|
| nodes:details | List daemon nodes and view their details, health, and stats (resource-scopable). Also: view a hosted node's provider firewall; also needs integrations:hosting:view on its connector |
| nodes:create | Create/enroll new nodes |
| nodes:delete | Delete a node (resource-scopable) |
| nodes:config:view | View node nginx config (resource-scopable) |
| nodes:manage | Node control: rename, lock or unlock service creation (stops new routes and containers from being placed there), change and apply a hosted node's provider firewall rules, edit nginx config, install the secure runtime, change service addresses, manage node folders, hosting power/resize/snapshot restore (resource-scopable) |
| nodes:logs | View daemon/nginx logs (resource-scopable) |
| nodes:console | Open interactive shell (resource-scopable) |
| nodes:files:read | Browse, open, copy, and download node files (resource-scopable) |
| nodes:files:write | Create, edit, upload, move, and delete node files (resource-scopable) |

### Ingress Groups
| Scope | Description |
|-------|-------------|
| ingress:groups:view | List ingress groups and view their members, routes, domains and delivery; place routes and domains on them (folder-scopable by node folder only) |
| ingress:groups:manage | Create, change and delete ingress groups, add, remove and reorder members; implies ingress:groups:view (folder-scopable by node folder only). Adding a member also needs nodes:manage on that node |

### Apps
| Scope | Description |
|-------|-------------|
| apps:view | View apps, environments, overview and activity (resource-scopable: <appId>, env/<envId> or folder/<id> of the Apps list); members still need their own view scopes. Without it an app is still listed when you can view one of its members (own grants, including folder grants on its environment or app folders), limited to the environments holding those members and to those members (access members) |
| apps:create | Create apps (folder-scopable: folder/<id> of the Apps list creates there) |
| apps:edit | Rename the app, create, rename and delete environments, move the Production marker, and manage folders of the Apps list; moving an app also needs apps:edit on it (resource-scopable: <appId>). App action scopes also take folder/<id> and then cover every app in that folder and its subfolders |
| apps:delete | Delete an app; members keep running and leave it (resource-scopable: <appId>) |
| apps:env:manage | Environment variables and secrets, allowed nodes, environment maintenance and access codes, moving resources in or out together with the resource's own edit scope (resource-scopable: <appId> or env/<envId>) |
| apps:promote | Promote one environment into another (resource-scopable on the target: <appId> or env/<envId>) |
| apps:operate | Shutdown, start and isolation; the app maintenance override needs it on the whole app (resource-scopable: <appId> or env/<envId>) |

### Administration
| Scope | Description |
|-------|-------------|
| admin:users | Manage users and permission groups. Also: manage administration user folders and placement |
| admin:users:impersonate | Temporarily act as another active user from a browser session |
| admin:groups | Manage permission groups. Also: manage permission group folders and placement |
| admin:audit | View audit log |
| audit:siem:view | View SIEM destinations and the audit delivery history |
| audit:siem:manage | Create, edit, test, and delete SIEM destinations and requeue failed deliveries |
| admin:details:certificates | View Opfield's internal system PKI and SSL certificates read-only; audit_system_pki_leaves also needs it |
| admin:system | System-level administration (protected) |
| admin:update | Apply system updates |
| admin:alerts | View and manage alerts |

### Opfield Settings
| Scope | Description |
|-------|-------------|
| settings:opfield:view | View Opfield settings: public URL, sign-in, SMTP, OAuth and MCP, network, environment, and relay settings |
| settings:opfield:edit | Edit those settings; SMTP and the email transport, the OIDC provider, the public URL, relaxing OIDC verified-email enforcement, OIDC user auto-creation and its default group, the sign-in methods, the MFA grace period, the absolute session lifetime, client IP trust and the outbound webhook policy also need admin:system (resubmitting current values does not) |

### Housekeeping
| Scope | Description |
|-------|-------------|
| housekeeping:view | View housekeeping config, stats, and history |
| housekeeping:manage | Run housekeeping manually and edit its config and schedule |

### Opfield diagnostics
| Scope | Description |
|-------|-------------|
| diagnostics:view | Opfield's own state and 48-hour history: host, process, Postgres, Redis, stack containers, background jobs, API latency |
| diagnostics:logs | Read the logs of Opfield's own containers; implies diagnostics:view |

### Licensing
| Scope | Description |
|-------|-------------|
| license:view | View license state |
| license:manage | Activate, update, or remove the license |

### Features
| Scope | Description |
|-------|-------------|
| ai:workspace:use | Access AI Workspace |
| feat:ai:use | Access Opfield Inference, personal usage, and personal inference token management |
| feat:ai:configure | Configure AI Workspace settings. Also: create, edit, enable, disable, and delete shared AI Workspace skills; view/manage sandbox jobs beyond the current user |
| ai:sandbox:use | Use AI sandbox runner tools. Also: allow medium sandbox resource tier |
| ai:sandbox:tier:high | Allow high sandbox resource tier |
| mcp:use | Allow a user account to access the remote MCP server with OAuth |

### Opfield Inference
| Scope | Description |
|-------|-------------|
| feat:ai:use | Use Opfield Inference, view personal usage, and create or revoke dedicated opfi_ inference tokens for the current user |
| inference:providers:view | View provider templates, connections, masked credentials, discovery, and quota |
| inference:providers:manage | Connect, update, synchronize, route, and disconnect inference providers. Also: atomically create, replace, publish, or delete logical inference models |
| inference:limits:manage | Configure default and per-user inference budgets |
| inference:usage:view | View system/user inference activity and raw accounting metadata |

### Docker: Containers
| Scope | Description |
|-------|-------------|
| docker:containers:view | List containers and deployments on a node and view their details (resource-scopable) |
| docker:containers:create | Create/deploy containers |
| docker:containers:edit | Edit container settings (resource-scopable) |
| docker:containers:manage | Start/stop/restart/kill/update containers (resource-scopable). Also: migrate containers and deployments between Docker nodes |
| docker:containers:environment | View/edit container environment variables and list secret keys (not values). An env-only change needs only this scope, including the container recreate it causes and saving a deployment's env alone (resource-scopable) |
| docker:containers:link | Be the target of a container link: other workloads reach one port of this container or deployment privately (resource-scopable). Creating a link also needs docker:containers:edit on the consumer (docker:compose:manage for Compose), plus docker:containers:environment when it sets variables |
| docker:containers:delete | Remove containers (resource-scopable) |
| docker:containers:console | Open exec terminal (resource-scopable) |
| docker:containers:files:read | Browse/read container files (resource-scopable). Also: export portable container archives |
| docker:containers:files:write | Create/edit/move/delete container files (resource-scopable) |
| docker:containers:secrets | Reveal and manage encrypted secrets; implies docker:containers:environment (resource-scopable) |
| docker:containers:webhooks | Configure CI/CD webhook URLs |
| docker:availability:manage | Enable, update, scale, heal, and disable multi-node Availability; implies docker:containers:view (resource-scopable; folder grants resolve through the container or Compose folder) |
| docker:containers:mounts | Change or remove legacy host bind mounts of a container/deployment; new host bind mounts are prohibited. Managed volumes need no mounts scope: attaching one needs docker:volumes:view on that volume plus the workload's own create or edit. Also required to give a workload with legacy host bind mounts a new image, command or runtime; environment, label, network and link changes that keep its image need none. Automatic Git deployments check it on the account that last saved the source, and webhook calls on the account that last saved the webhook (resource-scopable) |
| docker:folders:manage | Manage folders and placement for containers, deployments, Compose projects, networks, volumes, and images |

### Docker: Compose Projects
| Scope | Description |
|-------|-------------|
| docker:compose:view | Discover and inspect Compose projects, services, monitoring, logs, revisions, and activity (resource-scopable) |
| docker:compose:create | Validate and deploy a managed Compose project on an allowed node |
| docker:compose:manage | Adopt projects and manage lifecycle, revisions, secrets, and bindings (resource-scopable) |
| docker:compose:delete | Delete projects or run destructive down/delete-volume actions (resource-scopable) |

### Docker: Images
| Scope | Description |
|-------|-------------|
| docker:images:view | List images on a node |
| docker:images:pull | Pull images from registries into a node or image folder. Not needed to create or update a container or deployment: the workload's own create, edit or manage authorizes pulling its image |
| docker:images:delete | Remove/prune images |

### Docker: Volumes
| Scope | Description |
|-------|-------------|
| docker:volumes:view | List volumes; attach a managed volume to a container or deployment the caller may create or edit (resource-scopable) |
| docker:volumes:create | Create volumes |
| docker:volumes:edit | Rename, relabel, resize and adopt volumes |
| docker:volumes:delete | Remove volumes |
| docker:volumes:files:read | Browse/read volume files. Also: export portable volume archives |
| docker:volumes:files:write | Create/edit/upload/move/delete volume files |

### Docker: Networks
| Scope | Description |
|-------|-------------|
| docker:networks:view | List networks |
| docker:networks:create | Create networks |
| docker:networks:edit | Connect/disconnect containers. Also: remove networks |

### Docker: Registries
| Scope | Description |
|-------|-------------|
| docker:registries:view | List private registries |
| docker:registries:create | Add registries |
| docker:registries:edit | Edit/test registries. Also: remove registries |
| docker:registries:internal:pull | Legacy: lets the holder's API tokens pull these repositories without workload access. Registry access is a property of each API token now (manage_api_token registryAccess) |
| docker:registries:internal:push | Legacy: lets the holder's API tokens push to these repositories without workload access |

### Docker: Tasks
| Scope | Description |
|-------|-------------|

### Databases
| Scope | Description |
|-------|-------------|
| databases:view | List external connections and managed database instances and view their details (resource-scopable) |
| databases:create | Create external connections or deploy managed database instances |
| databases:edit | Edit external connections, managed instances and publication settings (resource-scopable); implies databases:bind. Also: manage database folders and placement |
| databases:bind | Link and unlink workload bindings of a managed database without changing the database; the target also needs docker:containers:environment + docker:containers:secrets (or docker:compose:manage for a Compose service) (resource-scopable) |
| databases:delete | Delete external connections or managed instances (resource-scopable) |
| databases:query:read | Run read-only queries (resource-scopable); implies databases:view for the same database |
| databases:query:write | Run write queries (resource-scopable); implies databases:query:read |
| databases:query:admin | Run admin queries with the connection's full credentials (resource-scopable); implies databases:query:write |
| databases:credentials:reveal | Reveal explicitly requested external or managed owner/published credentials (resource-scopable); does not reveal per-binding injected secrets by default |

### Database Backups
| Scope | Description |
|-------|-------------|
| databases:backups:view | List backup policies and run history (resource-scopable by database) |
| databases:backups:manage | Create, edit, and delete backup policies and remove runs from history (resource-scopable) |
| databases:backups:run | Start and cancel backup runs (resource-scopable) |
| databases:backups:restore | Restore a backup; restoring into an existing connection also needs it on the target (resource-scopable) |

Backups, retention and history deletion also need storage:objects:write on the destination storage, and restores need storage:objects:read on it; the executor Storage node needs no scope of its own. Restoring into a new managed database needs databases:create on the Storage node or the chosen folder.

### Storage
| Scope | Description |
|-------|-------------|
| storage:view | List and view external or managed storage connections (resource-scopable) |
| storage:create | Create external connections or managed object storage on an allowed folder/node |
| storage:edit | Edit/test connections and manage managed-storage lifecycle (resource-scopable). Also: manage storage folders and placement |
| storage:delete | Delete external or managed storage resources (resource-scopable) |
| storage:credentials:reveal | Reveal explicitly requested stored storage credentials or managed-storage root credentials (resource-scopable) |
| storage:iam | Create/remove scoped IAM keys and move links between clusters (resource-scopable); implies storage:bind |
| storage:bind | Create/delete managed-storage workload links without issuing access keys (resource-scopable); target workload scopes are also required |
| storage:objects:read | List buckets/objects, read metadata or objects, and create signed GET URLs (resource-scopable) |
| storage:objects:write | Upload objects, create prefixes, and delete objects (resource-scopable). Also lets backups write to the storage: the saved credentials go to the backup runner on a Storage node without being revealed to the caller |
| storage:objects:admin | Create or delete buckets (resource-scopable) |

### Logging
| Scope | Description |
|-------|-------------|
| logs:environments:view | List and view logging environments (resource-scopable). Also: list ingest tokens |
| logs:environments:create | Create logging environments |
| logs:environments:edit | Edit logging environments (resource-scopable). Also: delete logging environments; manage logging environment folders and placement |
| logs:tokens:manage | Create and revoke ingest tokens (resource-scopable by environment or environment folder) |
| logs:schemas:view | List and view logging schemas (resource-scopable by schema ID) |
| logs:schemas:create | Create logging schemas |
| logs:schemas:edit | Edit logging schemas (resource-scopable by schema ID). Also: delete logging schemas; manage logging schema folders and placement |
| logs:read | Search and inspect logs (resource-scopable by environment) |

### Notifications
| Scope | Description |
|-------|-------------|
| notifications:alerts:view | List and view alert rules and their fired alerts (resource-scopable: a rule or an alert rule folder) |
| notifications:alerts:manage | Create, edit, and delete alert rules (resource-scopable; on a folder it also creates there). Also: manage alert rule folders and placement of custom rules |
| notifications:webhooks:view | List and view notification webhooks and their delivery log (resource-scopable: a webhook or a webhook folder) |
| notifications:webhooks:manage | Create, edit, test, and delete webhooks; reveals webhook URLs, headers, and delivery payloads (resource-scopable; on a folder it also creates there). Also: manage notification webhook folders and placement of webhooks |

### Git Integrations
One set of scopes covers every Git provider (GitLab, GitHub, generic Git): the connector a grant names decides which qualifiers apply. The older integrations:gitlab:* and integrations:github:* names are accepted and stored as integrations:git:*.
| Scope | Description |
|-------|-------------|
| integrations:git:view | List and view Git connectors of every provider and their synced projects and repositories |
| integrations:git:manage | Create, edit, sync, test, and delete connectors |
| integrations:git:use | Use the connector's system credential instead of a personal credential; connect Docker and Pages build sources |
| integrations:git:repo:read | Read repositories, files, CI pipelines and job logs, and GitLab CI/CD variable keys (never values) |
| integrations:git:repo:write | Commit files and change CI config, variables, secrets, webhooks, and registry settings; read GitHub Actions variable values |
| integrations:gitlab:sandbox:clone | Clone a GitLab repository into the AI sandbox; keeps its GitLab name and qualifiers and implies integrations:git:view with the same qualifier |

Git scopes can be limited with stable IDs: \`<scope>:<connectorId>\` (every repository of one connector), GitLab \`<connectorId>/group/<groupId>\` (the group, its subgroups and their projects) or \`<connectorId>/project/<projectId>\`, GitHub \`<connectorId>/owner/<ownerId>\` or \`<connectorId>/repo/<repoId>\`. Generic Git and \`:manage\` take the connector only; creating connectors needs unqualified \`:manage\`.
- To grant by path, call find_git_scope_target (provider, connectorId, kind group/project/owner/repo, path such as \`team/sub\`) for the stable qualifier, or pass \`<connectorId>/<kind>/path/<path>\` to create_group/update_group or additional user permissions: the save stores the resolved ID. A group grant covers its subgroups, so one group qualifier is enough for a subtree. Without an exact path, \`manage_integration_connector\` \`scope_target_search\` (provider gitlab or github, connectorId, query) lists matching targets with their qualifiers, and \`scope_target_resolve\` (ids) turns the qualifiers in existing scopes back into names.
- A repository operation is allowed by the unqualified scope, the connector, any containing group/owner, or the exact project/repository; implied view applies per qualifier (\`repo:write:<connectorId>/project/42\` also grants \`view\` there).
- The connector credential is used when \`:use\` covers the repository the same way, the personal credential otherwise.
- Connector, project and repository lists only show what the caller's grants cover; the build source repository list shows what \`:use\` covers.
- Connecting a Docker or Pages build source, or changing its connector, repository or branch, needs \`integrations:git:use\` on the repository (any covering qualifier), not \`repo:read\` or a personal credential. Saving other source settings, manual builds and automatic builds (poll, webhook) need only the workload's own permissions and never depend on anyone's current Git scopes; builds use the connector credential, limited to the repositories the connector itself reaches.
- Tokens and MCP grants are bounded per qualifier by the owner's grants; for repository operations both the token and the owner's current scopes must cover the repository (a token limited to a project inside the owner's group works; a token limited to a group whose owner holds one project reaches that project only).

### Other Integrations
| Scope | Description |
|-------|-------------|
| integrations:ssh:view | View configured external SSH servers |
| integrations:ssh:manage | Add, configure, and delete external SSH servers and jump hosts |
| integrations:ssh:use | Run commands and file operations on configured external SSH servers |
| integrations:cloudflare:view | View Cloudflare connectors and their synchronization status. Also: refresh Cloudflare zones and token capabilities with the connector credential |
| integrations:cloudflare:manage | Create, edit, test, rotate, and delete Cloudflare connectors |
| integrations:hosting:view | View hosting provider accounts (restrictable to connector ID) |
| integrations:hosting:manage | Create, reconfigure, and synchronize hosting accounts and read their secrets (restrictable to connector ID) |

### Hosting
| Scope | Description |
|-------|-------------|
| hosting:resources:view | View provider inventory (restrictable to connector ID) |
| hosting:resources:create | Create hosted nodes (restrictable to connector ID); also needs nodes:create |
| hosting:resources:manage | Start, shut down, reboot and resize a hosted VM, and restart its daemon through an independent provider channel (restrictable to resource ID) |
| hosting:resources:delete | Destroy a hosted VM or cancel a HOSTKEY rental (restrictable to resource ID) |
| hosting:snapshots:view | View VM snapshots and snapshot folders (restrictable to resource ID); also needs VM inventory and bound-node details access |
| hosting:snapshots:manage | Create and delete VM snapshots and organize them into folders (restrictable to resource ID); creating also needs configuration access to bound nodes |
| hosting:snapshots:restore | Restore a VM snapshot, replacing disk data (restrictable to resource ID) |
| hosting:billing:view | Read account finances (restrictable to connector ID); never implied by node access |

### Status Page
| Scope | Description |
|-------|-------------|
| status-page:view | View status page config, services, incidents, and preview |
| status-page:manage | Edit status page settings and exposed services |
| status-page:incidents:manage | Create, promote, edit, post updates to, resolve and delete incidents |

## Built-in Groups

| Group | Description |
|-------|-------------|
| system-admin | Every scope, including admin:system |
| admin | Every scope except admin:system, admin:users:impersonate, settings:opfield:edit, nodes:console, the hosting:* and integrations:hosting:* scopes, Docker registry create and edit (edit includes delete), and the legacy docker:registries:internal:* scopes |
| operator | Day-to-day operations: storage connections and objects (no credential reveal, IAM keys, or bucket admin) with storage:objects:write for backups, database backup policies and runs (no restore), PKI certificates and templates, domains (edit includes delete), routes and Pages without delete, SSL, ACL, node details, config view, logs, and files, Docker containers, deployments and Compose with create, image pull, secrets, console and moving workloads between nodes but without delete, mounts or container file reads and writes, volumes with file reads and export, Git connectors of every provider with use for build sources but no repository content, read-only images, networks, and registries, databases with queries, notifications, log search and ingest tokens, alerts, AI Workspace, and MCP |
| viewer | Read-only: storage, backups, PKI, domains, routes, nginx templates, Pages, SSL, ACL, Docker without volume file contents, databases, notification alerts without webhooks, logging including log search and the ingest token list, Git connectors of every provider and Cloudflare connectors, plus AI Workspace |
| guest | Account access only — no infrastructure permissions |

Custom groups can be created with any combination of scopes.

## Nested Groups & Inheritance
Groups can have a parent group. Inherited scopes from all ancestors are added to the effective scopes. Cycle detection prevents circular inheritance. Built-in groups cannot be modified.

## Resource-Scoped Permissions
Scopes marked "resource-scopable" support resource-level suffixes (e.g., "pki:cert:issue:ca-uuid" or "nodes:details:node-uuid"). Docker container scopes use "docker:containers:<action>:<node-id>" for a whole node or "docker:containers:<action>:<node-id>/<stable-resource-id>" for one container or deployment. Compose scopes use "docker:compose:<action>:<node-id>" for a whole node or "docker:compose:<action>:<node-id>/<project-id>" for one project. Without a suffix, the scope applies to all resources.

Folder grants: scopes of foldered resources accept "<scope>:folder/<folder-id>". The grant covers every resource in that folder and its subfolders, including resources created or moved there later, and stops covering a resource that leaves the folder. Creation scopes accept a destination instead: "proxy:create:folder/<folder-id>" or "proxy:create:node/<node-id>" lets the caller create in that folder or on that node only; pass the folderId (and nodeId) when creating. list_resource_folders shows a folder-scoped caller its granted folders even while they are empty, and list_nodes with a type shows creators the nodes they may create on. Route creators can also use list_route_ingress_nodes, and create_route may omit nodeId when a registered domain pins the ingress node or only one node is eligible.

Implied scopes: any action scope in a family except creation scopes (\`*:create*\`, \`docker:images:pull\`, \`ssl:cert:issue\`, \`pki:cert:issue\`) implies that family's view scope with the same suffix, including delete scopes, so "proxy:edit:<route-id>" also lets the caller view that route and "databases:query:read:<database-id>" lets it view that database. ssl:cert:issue implies ssl:cert:renew (not view), and docker:containers:secrets also implies docker:containers:environment with the same suffix.

## Limited Access (folders, nodes, resources)
Access limited to folders, nodes or resources is normal. If you can't see or do something at the root, check get_my_access; folder-limited access is normal, so work inside the granted folders.
- get_my_access (MCP also serves it as the opfield://access resource; REST: GET /api/auth/me/access) groups the caller's access by area: broad or limited, the granted folders (id, name, path), nodes, accounts and specific resources with their actions, and where it may create (create.atRoot, create.folders, create.nodes). Tokens and OAuth/MCP grants are reported as bounded by the owner's current access.
- MCP adds a short summary of limited access to the server instructions at connect time.
- List tools return the subset the caller can access; an empty list is not a denial. list_resource_folders shows every folder the caller holds any grant on (even an empty one) with access.actions and access.canCreate.
- A create without a destination targets the root. With folder- or node-limited create access, pass folderId (and nodeId where the tool takes one); a refused root create names the folders and nodes that hold the grant.
- A permission error that says the access is limited is not "no access": retry inside the listed folders, nodes or resources. Report a missing permission only when get_my_access shows no grant for the action anywhere.

## Scope Containment Rule
A user can only manage another user whose scopes are a subset of their own.`;
