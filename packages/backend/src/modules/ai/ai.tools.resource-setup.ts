import type { AIToolDefinition } from './ai.types.js';

export const RESOURCE_SETUP_AI_TOOLS: AIToolDefinition[] = [
  {
    name: 'upload_pages_artifact',
    description:
      'Publish a static site to a Page Project through authenticated MCP: one HTML file (format "html"; it becomes index.html) or a .tar.gz archive with index.html at its root. Send only the fields the operation uses and leave every other field out: no "", 0 or empty source object (they fail validation). ' +
      'With a shell, operation "link" { projectId } returns a one-time upload URL (valid 15 minutes) with ready curl commands for an archive, a build folder packed on the fly (`tar czf - -C dist . | curl ... --data-binary @- <url>`) or an HTML file; the curl response is the finalized Deployment with its links, and an interrupted transfer leaves nothing behind. ' +
      'Without a shell, three calls publish a small HTML file: ' +
      '(1) begin { operation: "begin", projectId, format: "html", declaredSizeBytes: 66, sha256: "<lowercase hex SHA-256 of those exact 66 bytes>" } returns { deployment, upload: { id, offset } }; begin takes no content, and its Deployment (status "uploading") serves nothing until finalize. ' +
      '(2) chunk { operation: "chunk", projectId, uploadId: upload.id, offset: 0, contentBase64: "<canonical base64 of the bytes>" } returns { offset, complete }; send further chunks (at most 1 MiB decoded each) from the returned offset until complete is true, which means offset equals declaredSizeBytes. ' +
      '(3) finalize { operation: "finalize", projectId, uploadId } validates and publishes the Deployment and returns { deployment, links }: share links.preview.url (status "ready"); never build a preview host yourself. There is no separate activate or publish step. ' +
      'declaredSizeBytes and sha256 cover every byte you send, including a final newline; deployment.artifactSha256 in the result is the hash of the stored archive (generated for an HTML file), so it differs from the declared sha256 and is not an error. cancel { uploadId } stops an unfinished upload and deletes its Deployment. ' +
      'With a Tag set at link or begin, links.tag is the stable Tag preview URL (`<project hash>-<tag>`); a link still being published is returned with status "pending" after about 15 seconds instead of null. When the Deployment is stored but cannot be published yet (its node is offline or out of Pages storage), finalize still succeeds with links null and publication { status: "retrying", code, message }: Opfield publishes it by itself within 48 hours once that is resolved, so never upload it again. A full Opfield host disk refuses the upload at begin (PAGES_HOST_DISK_FULL, with the real fill level). Optional expiresAt or expiresInHours (one of them, never both) makes maintenance delete the Deployment, its previews and files later; leave both out for a Deployment that does not expire. Needs pages:deploy. Authentication comes from the MCP connection; never pass a token or Authorization value.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['link', 'begin', 'chunk', 'finalize', 'cancel'] },
        projectId: {
          type: 'string',
          description:
            'Page Project UUID (project_list or project_create). Required for link and begin; chunk, finalize and cancel find the upload by uploadId and accept the same projectId.',
        },
        declaredSizeBytes: {
          type: 'number',
          description:
            'begin: exact size in bytes of everything the chunks will send (the HTML file or the archive), counting a final newline.',
        },
        sha256: {
          type: 'string',
          description:
            'Lowercase hex SHA-256 of exactly those bytes (the HTML file itself for format "html"); required for begin, optional check for link.',
        },
        idempotencyKey: {
          type: 'string',
          description:
            'begin: optional; repeating begin with the same key returns the same upload. Leave out when unused.',
        },
        tag: {
          type: 'string',
          description:
            'link or begin: optional mutable Tag to publish after finalize, for a stable preview link. Leave out when not needed: `latest` is reserved and moves to every ready Deployment by itself. Lowercase DNS label; new Tags are at most 50 characters so `<hash>-<tag>` fits one DNS label.',
        },
        format: {
          type: 'string',
          enum: ['tar.gz', 'html'],
          description: 'link or begin: artifact format. Omit to detect from content (gzip archive or HTML).',
        },
        expiresAt: {
          type: 'string',
          description:
            'link, begin or finalize: optional ISO 8601 expiry (5 minutes to 1 year ahead), instead of expiresInHours. null at finalize clears it. Leave out for no expiry.',
        },
        expiresInHours: {
          type: 'number',
          description:
            'link, begin or finalize: optional lifetime in whole hours (1-8760), instead of expiresAt. Leave out for no expiry.',
        },
        source: {
          type: 'object',
          description: 'link or begin: optional provenance (repository, commit). Leave out when there is none.',
          properties: {
            provider: { type: 'string' },
            repository: { type: 'string' },
            commitSha: { type: 'string' },
            ref: { type: 'string' },
            mergeRequest: { type: 'string' },
            actor: { type: 'string' },
          },
          additionalProperties: false,
        },
        uploadId: { type: 'string', description: 'chunk, finalize or cancel: upload.id from the begin result.' },
        offset: {
          type: 'number',
          description: 'chunk: 0 for the first chunk, then the offset the previous chunk returned.',
        },
        contentBase64: {
          type: 'string',
          maxLength: 1_398_104,
          description:
            'chunk only: canonical base64 (no line breaks) of the next bytes of the HTML file or archive, at most 1 MiB decoded. begin and finalize take no content.',
        },
      },
      required: ['operation'],
      additionalProperties: false,
    },
    destructive: true,
    category: 'Pages',
    requiredScope: 'pages:deploy',
    invalidateStores: [],
    historyRetention: { mode: 'never_full' },
    mcpOnly: true,
  },
  {
    name: 'manage_pages',
    description:
      'Inspect and manage Pages profiles, Projects, Deployments, Tags, deploy tokens, runtime configuration, and Git sources. Send only the fields the operation uses; leave the rest out (no "", 0 or empty values). To publish a site: project_create { name, nodeId } (nodeId of a Pages-capable ingress node; folderId only to place it in a folder), then upload the files with upload_pages_artifact, whose finalize result carries links.preview.url. deployment_get, deployment_links, deployment_pin and deployment_delete need projectId and deploymentId; every deployment_* and tag_* operation needs projectId. project_placement_options lists nodes a Project can be created on or migrated to; project_migrate also needs pages:create for the target node, and source_upsert needs pages:edit and pages:deploy. source_sync (Sync now; pages:deploy, like source_build) checks the branch for a new commit now and queues the automatic build only when the source builds automatically and the head changed or has no build yet; it returns { source, changed, build } and needs no integrations:<provider>:use. source_repositories lists only repositories the integrations:<provider>:use grants of the caller cover and returns { repositories, truncated } (pass search to find repositories past the listing bound); source_discover, and source_upsert that connects a source or changes its connector, repository or branch, also need integrations:<provider>:use on the repository (unqualified or limited to its connector, GitLab group, GitHub owner, or the project/repository itself); other source_upsert changes and source_build need only the Pages scopes. project_update with accessListId protects every preview host of the Project (needs pages:edit and acl:view on the list; null removes it). project_rotate_preview_hash (pages:edit) gives the Project a new preview hash and Deployment slugs and revokes every old preview link at once. deployment_delete also cancels a Deployment whose upload was never finalized. deployment_links returns the preview and Tag preview URLs of one Deployment; tag_list includes each Tag preview link. Pages must be licensed and enabled for runtime-changing operations. Artifact bytes use the MCP-only upload_pages_artifact tool or the REST resumable deploy API, not this metadata tool. To create inside an app environment, pass folderId from get_app placementFolderIds.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'profile_get',
            'profile_options',
            'profile_configure',
            'profile_disable',
            'project_list',
            'project_get',
            'project_get_by_slug',
            'project_placement_options',
            'project_create',
            'project_update',
            'project_rotate_preview_hash',
            'project_migrate',
            'project_delete',
            'deployment_list',
            'deployment_get',
            'deployment_links',
            'deployment_pin',
            'deployment_delete',
            'tag_list',
            'tag_move',
            'tag_delete',
            'token_list',
            'token_create',
            'token_revoke',
            'config_list',
            'config_save_default',
            'config_save_tag',
            'config_reset_tag',
            'source_get',
            'source_repositories',
            'source_discover',
            'source_upsert',
            'source_remove',
            'source_build',
            'source_sync',
            'source_secret_list',
            'source_secret_upsert',
            'source_secret_delete',
          ],
        },
        projectId: { type: 'string', description: 'Page Project UUID.' },
        slug: { type: 'string', description: 'Page Project slug for project_get_by_slug.' },
        deploymentId: { type: 'string', description: 'Page Deployment UUID.' },
        tagId: { type: 'string', description: 'Page Tag UUID for runtime config overrides.' },
        tokenId: { type: 'string', description: 'Page deploy token UUID.' },
        tag: { type: 'string', description: 'Mutable Tag name for move/delete.' },
        page: { type: 'number' },
        limit: { type: 'number' },
        includeDeleted: {
          type: 'boolean',
          description: 'deployment_list only: also list deployments whose files retention already removed.',
        },
        search: { type: 'string' },
        folderId: { type: 'string' },
        excludeAppMembers: {
          type: 'boolean',
          description: 'project_list: leave out Projects that belong to an app.',
        },
        appId: { type: 'string', description: 'project_list: only Projects of this app (any environment).' },
        name: { type: 'string' },
        description: { type: 'string' },
        nodeId: { type: 'string' },
        targetNodeId: { type: 'string' },
        appearanceColor: { type: 'string' },
        maxDeployments: { type: 'number' },
        storageQuotaBytes: { type: 'number' },
        accessListId: {
          type: ['string', 'null'],
          description: 'project_update: access list UUID applied to every preview host, or null to remove it.',
        },
        pinned: { type: 'boolean' },
        allowedTagPatterns: { type: 'array', items: { type: 'string' } },
        allowUserTag: { type: 'boolean' },
        expiresAt: { type: 'string', description: 'Optional ISO 8601 expiration timestamp.' },
        source: { type: 'string', description: 'Valid JSON object source assigned to window.runtime.config.' },
        expectedGeneration: { type: 'number' },
        enabled: { type: 'boolean' },
        domainId: { type: 'string' },
        certificateId: { type: 'string' },
        labelTemplate: { type: 'string' },
        acknowledgeSameRegistrableDomain: { type: 'boolean' },
        sourceConnectorId: { type: 'string', description: 'Allowlisted Git connector UUID.' },
        repositoryProjectId: { type: 'string', description: 'Allowlisted remote repository project UUID.' },
        branch: { type: 'string' },
        applicationRoot: { type: 'string' },
        packageManager: { type: 'string', enum: ['npm', 'pnpm', 'yarn'] },
        packageManagerVersion: { type: 'string' },
        nodeVersion: { type: 'string', enum: ['20', '22', '24'] },
        buildScript: { type: 'string' },
        artifactDirectory: { type: 'string' },
        publishTag: { type: 'string' },
        autoBuild: { type: 'boolean' },
        autoDeploy: { type: 'boolean' },
        buildArgs: { type: 'object', description: 'Public build variables.' },
        buildSecretNames: { type: 'array', items: { type: 'string' } },
        policy: {
          type: 'object',
          description:
            'Build policy of the source. Pages builds are not blocked by vulnerability findings, so it has no effect today; keys you omit keep their saved values.',
          additionalProperties: false,
          properties: {
            vulnerabilityThreshold: {
              type: 'string',
              enum: ['critical', 'high', 'medium', 'low', 'none', 'disabled'],
            },
            vulnerabilityScope: {
              type: 'string',
              enum: ['all', 'application', 'fixable_application', 'fixable_all'],
            },
          },
        },
        commitSha: { type: 'string' },
        force: { type: 'boolean' },
        secretName: { type: 'string' },
        secretValue: { type: 'string', description: 'Write-only Build Secret value.' },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Pages',
    requiredScope: 'pages:view',
    invalidateStores: [],
    historyRetention: { mode: 'summary_only' },
  },
  {
    name: 'manage_route',
    description:
      'Route inspection, maintenance access, and config validation. Operations: get_config (full Route settings; Page targets and advanced config follow the caller scopes, stored raw config needs proxy:raw:read), get_by_slug, health_history, secure_link_status (the Secure Link state and runtime of the Docker target of the Route, with hasPrimary false and null primary fields for another target such as Pages, and additionalLinks: the user-managed links and the links of additional routes, each with purpose, referenceId and label, the additional route path for a route-owned one), access_logs (newest nginx access and error log lines, up to tail 200; for a Route on an ingress group the lines of every member merged by time, each with its nodeId), maintenance_access_code (5-minute code that lets a browser view the Route during maintenance; needs proxy:maintenance:bypass; refused with MAINTENANCE_ACCESS_UNAVAILABLE for a Route whose config sets secure_link, whose maintenance page has no team access), validate_config (check an advanced snippet or, with mode raw, a raw nginx config; needs proxy:advanced or proxy:raw:write on routeId, or on the folderId/nodeId destination of a Route about to be created; proxy:unrestricted skips the directive restrictions), missing_domains (for a Route about to be created: domainNames plus folderId and nodeId or ingressGroupId; each hostname no registered domain covers, with status create and the Cloudflare zoneName, or unavailable with code and reason; needs proxy:create; create_route createMissingDomains creates them). Change Routes with update_route, set_route_maintenance, update_route_raw_config, and toggle_route_raw_mode.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'get_config',
            'get_by_slug',
            'health_history',
            'secure_link_status',
            'access_logs',
            'maintenance_access_code',
            'validate_config',
            'missing_domains',
          ],
        },
        domainNames: {
          type: 'array',
          items: { type: 'string' },
          description: 'missing_domains: hostnames of the Route about to be created',
        },
        ingressGroupId: {
          type: 'string',
          description: 'missing_domains: ingress group the Route about to be created is served by',
        },
        tail: { type: 'number', description: 'Number of log lines for access_logs (default 100, max 200)' },
        routeId: { type: 'string', description: 'Route UUID; optional for validate_config' },
        folderId: {
          type: ['string', 'null'],
          description:
            'validate_config without routeId, missing_domains: destination folder UUID of the Route about to be created',
        },
        nodeId: {
          type: 'string',
          description:
            'validate_config without routeId, missing_domains: destination ingress node UUID of the Route about to be created',
        },
        slug: { type: 'string', description: 'Route slug for get_by_slug' },
        snippet: { type: 'string', description: 'Advanced snippet or raw nginx config for validate_config' },
        mode: { type: 'string', enum: ['advanced', 'raw'], description: 'validate_config mode (default: advanced)' },
      },
      required: ['operation'],
      additionalProperties: false,
    },
    destructive: true,
    category: 'Ingress',
    requiredScope: 'proxy:view',
    invalidateStores: [],
  },
  {
    name: 'manage_additional_route',
    description:
      'List, inspect, create, update, retry, or delete one path-based Additional Route on a managed ingress Route. Docker targets automatically provision route-owned Secure Links; Pages targets reference a Page Project Tag.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['list', 'get', 'create', 'update', 'retry', 'delete'] },
        routeId: { type: 'string', description: 'Parent Route UUID' },
        additionalRouteId: { type: 'string', description: 'Additional Route UUID for get/update/retry/delete' },
        path: { type: 'string' },
        enabled: { type: 'boolean' },
        targetKind: { type: 'string', enum: ['manual', 'docker_container', 'docker_deployment', 'pages'] },
        forwardHost: { type: 'string' },
        forwardPort: { type: 'number' },
        forwardScheme: { type: 'string', enum: ['http', 'https'] },
        dockerNodeId: { type: 'string' },
        dockerContainerName: { type: 'string' },
        dockerComposeProjectId: { type: 'string' },
        dockerComposeServiceName: { type: 'string' },
        dockerDeploymentId: { type: 'string' },
        dockerContainerPort: { type: 'number' },
        pageProjectId: { type: 'string' },
        pageTagId: { type: 'string' },
        advancedConfig: { type: 'string' },
        stripPrefix: { type: 'boolean' },
        websocketSupport: { type: 'boolean' },
        requestBuffering: { type: 'boolean' },
        responseBuffering: { type: 'boolean' },
        connectTimeoutSeconds: { type: 'number' },
        readTimeoutSeconds: { type: 'number' },
        sendTimeoutSeconds: { type: 'number' },
      },
      required: ['operation', 'routeId'],
    },
    destructive: true,
    category: 'Ingress',
    requiredScope: 'proxy:view',
    invalidateStores: ['proxy-hosts'],
    historyRetention: { mode: 'summary_only' },
  },
  {
    name: 'manage_additional_secure_link',
    description:
      'List, create, retry, retarget, or delete Additional Secure Links from a Route to Docker workloads or managed S3 storage. For managed_storage pass managedStorageId; the private relay needs no shared network or published S3 port, and S3 authentication remains required. A Route config references a link as {{additionalSecureLinks.<name>}}; the value already includes its scheme, so write proxy_pass {{additionalSecureLinks.<name>}}; without a scheme of its own. retarget (bindingId plus the new target fields: upstreamKind and managedStorageId, or the Docker fields) points an existing link at a new target in place, keeping its id and name so the Route config keeps working; moving a managed storage link to another managed storage cluster keeps it active and restores the old cluster if the new one does not answer. Route-owned bindings are managed only through manage_additional_route.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['list', 'create', 'retry', 'retarget', 'delete'] },
        routeId: { type: 'string', description: 'Parent Route UUID' },
        bindingId: { type: 'string' },
        name: { type: 'string' },
        upstreamKind: { type: 'string', enum: ['docker_container', 'docker_deployment', 'managed_storage'] },
        managedStorageId: { type: 'string', description: 'Managed storage UUID for managed_storage target.' },
        forwardScheme: { type: 'string', enum: ['http', 'https'] },
        dockerNodeId: { type: 'string' },
        dockerContainerName: { type: 'string' },
        dockerComposeProjectId: { type: 'string' },
        dockerComposeServiceName: { type: 'string' },
        dockerDeploymentId: { type: 'string' },
        dockerContainerPort: { type: 'number' },
      },
      required: ['operation', 'routeId'],
    },
    destructive: true,
    category: 'Ingress',
    requiredScope: 'proxy:view',
    invalidateStores: ['proxy-hosts'],
    historyRetention: { mode: 'summary_only' },
  },
  {
    name: 'manage_managed_database',
    description:
      'Provision and manage Opfield-managed Postgres, key-value store (type redis; works with Redis clients; new stores run Valkey), or ClickHouse instances and their workload bindings. Read the catalog before create, poll get until ready, and create a binding only after the database is ready. A binding may target a stopped, crash-looping, failed or not yet deployed workload (a deployment whose first Git build rollout failed included): create_binding and delete_binding save the link into the workload configuration and return without waiting for the workload to become healthy; list_bindings shows observedState target_applied until the workload next starts or finishes its rollout (retry the source build to deploy it), then active. A Git-source container whose first build has not created it yet is linked by its name (permissions are checked on its reserved identity); the first build starts it with the link. A Compose service may be linked before the first revision of the project, or while a build rollout or another operation holds the project, by a service name the next revision defines (manage_docker_source get lists composeServiceNames, the services of the Compose file the source resolved): the link is target_applied until that revision runs it, and fails with the reason when that revision lacks the service. Applying any Compose revision uses the links that exist then, so a link deleted after a build rollout made its revision is left out. A deployment rollback or an older Compose revision keeps the current links. A link rollout keeps the workload image, so it needs no docker:containers:mounts even when the workload has host bind mounts. create_binding and delete_binding need databases:bind on the database (databases:edit includes it) plus the target workload binding scopes. reveal_credentials and rotate_credentials return the direct-access credentials of a published instance (databases:credentials:reveal; rotation also needs databases:edit); reveal_binding_credentials returns the credentials of one binding and also needs the target workload binding scopes. logs returns recent container log lines; get_binding_runtime reports the link runtime of one binding. move_to_valkey_check (databases:edit) reads a running key-value store that still runs Redis and returns what a move to Valkey would copy: keys, pendingStreamEntries, blockers and estimatedPauseSeconds (tell the user these before moving). move_to_valkey (databases:edit, only when the user asks) moves it: writes pause while every key is copied (reads keep working), the store goes back to Redis if anything fails, a store with blockers (Bloom or cuckoo filters, time series, vector sets, search indexes) is refused before anything changes, and a store with pending stream entries is refused unless acceptPendingStreamLoss is true (the consumer groups move, their pending entries do not; set it only after the user accepted that loss). A move is refused while the app environment of the store is isolated by the kill switch (APP_ISOLATED); a store paused by an app shutdown is not running, so the app must be started first. Credential operations are refused while impersonating. Opfield renews the TLS certificate automatically before it expires; certificate_status (databases:view) shows its expiry, renewal state and last renewal error, and rotate_certificate (databases:edit) renews it now with an in-place engine reload (allowRestart permits a restart when the engine does not load it). To create inside an app environment, pass folderId from get_app placementFolderIds. ' +
      "PostgreSQL extensions: extensions (databases:view) lists the curated extensions with status enabled, update_available, available, needs_bundle (a download of bundleSizeBytes into the database volume), needs_image_update or unavailable (not in this version), plus imageUpdateAvailable, pending and lastError; daemonUpdateRequired true means the node daemon must be updated first. enable_extension, disable_extension and update_extension (databases:edit, extension = the name) change one: an extension with restartToEnable/restartToDisable restarts the database (a rolling update on several servers), a download needs room on the volume (EXTENSION_NEEDS_STORAGE), disable never cascades (EXTENSION_HAS_DEPENDENTS lists what depends on it), a database that is not running refuses a change (EXTENSION_ENGINE_STOPPED: start it first); tell the user about a restart or a download before changing. needs_image_update means the database runs the official image: update with imageUpdate true moves it to Opfield's image of the same version (data kept, one restart) and adds the extensions. While pending is set the change continues on its own; poll extensions. " +
      'Availability (Team plan or higher, multi-node-availability; one database on 2 to 5 storage nodes, each on its own host): availability_preflight (with databaseId for an existing database; without it, for create, from type, version, nodeId and availability.nodeIds) shows mode (automatic with witnesses, else manual), voters, witnesses, rttP50Ms, the default durability and lossWindowText, blockers and warnings; tell the user the loss window before turning it on. create takes availability {nodeIds (the other servers), witness {relayIds, nodeId}, durability synchronous|asynchronous, manual, priorityMode}; make_available turns it on for an existing database (same availability object). Loss on an unplanned failover: synchronous loses no acknowledged commit while the copy confirms (a copy that stops confirming for 10 s is dropped from sync and automatic failover waits until it catches up); asynchronous loses up to maxLagBytes (1 MiB by default) plus about 1 s; key-value stores replicate asynchronously only. Two servers without a witness host make a replicated pair with manual failover only. availability (databases:view) reads members (role, eligible, lag, sync state), voters, witnesses, state and reason, and changesBlocked; availability_events lists failovers, switches and other events (page, limit). update_availability changes availability.durability, priorityMode, failbackDelaySeconds, syncDegradeAfterSeconds, maxLagBytes and witness. add_member (nodeId, priority), remove_member (memberId), rebuild_member (memberId) and disable_availability (keepMemberId = the primary) change the servers; when no member holds the primary role (members that cannot take over) a disable fails after 3 minutes and disable_availability with force true keeps keepMemberId or the member with the most recent data (the user decides, the others lose their data). availability lists the members in failover order (priority, higher first); reorder_members (memberIds: every member once, the preferred first) sets that order: which copy takes over first, and with priorityMode the server the primary moves back to once it was eligible for failbackDelaySeconds. It never moves the primary by itself. make_primary (memberId) switches the primary: planned when the primary serves and the copy is eligible (no loss); otherwise it is refused with AVAILABILITY_LOSSY_PROMOTION and the estimated loss unless acceptDataLoss is true, which only the user may decide. A member whose server does not report cannot become the primary: make_primary to it is refused with 409 AVAILABILITY_MEMBER_NOT_CONNECTED (details.memberId, details.nodeId, details.lastReportedAt); pick another member or wait until the server reports. Changing operations need databases:edit. On several servers, update (settings or version), restart, pause, unpause and delete act on every server: copies first, the primary hands over to an updated copy without loss when it needs a restart, pause keeps the role of the primary (no failover), delete turns availability off first; TLS on/off is refused (AVAILABILITY_TLS_CHANGE). After the license grace period make_primary, rebuild_member, remove_member, disable_availability and reads keep working; make_available, add_member, update_availability, reorder_members and create with availability are refused. A create with availability that fails on a server, or whose servers did not all answer within 180 s, answers 409 AVAILABILITY_CREATE_FAILED with the reason, but the database exists: it stays on its first server with availability off and is never deleted for the failure (details.kept true, details.id, details.managedDatabaseId, details.name, details.nodeId, details.nodeName; list with name finds it too); fix the cause, then make_available, or delete it. A failed create is never answered as created. Rarely a create answers with setupPending true and status creating (a server still held a setup step when the wait ended): poll get until status leaves creating; availabilityFailure names a failure (status stays creating while the availability of the failed create is turned off). Availability operations run one at a time: another one, or a delete, while one runs is refused with 409 AVAILABILITY_OPERATION_PENDING (details.kind and details.step name the running operation; poll availability until operation is null, then retry). reorder_members that does not list every member exactly once is refused with 400 INVALID_AVAILABILITY_MEMBER_ORDER (details.missing, details.unknown, details.duplicates).',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'catalog',
            'list',
            'get',
            'create',
            'update',
            'retry',
            'restart',
            'pause',
            'unpause',
            'move_to_valkey_check',
            'move_to_valkey',
            'rotate_certificate',
            'certificate_status',
            'delete',
            'list_bindings',
            'create_binding',
            'delete_binding',
            'reveal_credentials',
            'rotate_credentials',
            'logs',
            'get_binding_runtime',
            'reveal_binding_credentials',
            'availability',
            'availability_preflight',
            'availability_events',
            'make_available',
            'update_availability',
            'add_member',
            'reorder_members',
            'remove_member',
            'make_primary',
            'rebuild_member',
            'disable_availability',
            'extensions',
            'enable_extension',
            'disable_extension',
            'update_extension',
          ],
        },
        databaseId: { type: 'string', description: 'Managed database instance ID.' },
        extension: {
          type: 'string',
          description: 'enable_extension, disable_extension, update_extension: the extension name from extensions.',
        },
        availability: {
          type: 'object',
          description:
            'create, availability_preflight, make_available: { nodeIds (servers besides nodeId), witness { relayIds, nodeId } or null, durability, manual, priorityMode }. update_availability: { durability, priorityMode, failbackDelaySeconds, syncDegradeAfterSeconds, maxLagBytes, witness }.',
        },
        memberId: {
          type: 'string',
          description: 'Availability member ID (remove_member, rebuild_member, make_primary).',
        },
        memberIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'reorder_members: every availability member ID once, in the new failover order (the preferred server first).',
        },
        keepMemberId: { type: 'string', description: 'disable_availability: the primary member that stays.' },
        force: {
          type: 'boolean',
          description:
            'disable_availability only: when no member holds the primary role, keep keepMemberId (or the member with the most recent data) without waiting. Only after the user agreed.',
        },
        acceptDataLoss: {
          type: 'boolean',
          description:
            'make_primary only: allow a switch that can lose recent writes. Set it only after the user accepted the loss.',
        },
        priority: {
          type: 'number',
          description: 'add_member: failover preference 0-98 (higher first); reorder_members changes the order later.',
        },
        page: { type: 'number', description: 'availability_events page (default 1).' },
        limit: { type: 'number', description: 'availability_events page size, 1-200 (default 50).' },
        bindingId: { type: 'string', description: 'Managed database binding ID.' },
        name: { type: 'string' },
        folderId: { type: ['string', 'null'], description: 'Optional destination folder UUID for create.' },
        tailLines: { type: 'number', description: 'Log lines for logs, 1-5000 (default 500).' },
        timestamps: { type: 'boolean', description: 'Prefix log lines with timestamps (default true).' },
        type: {
          type: 'string',
          enum: ['postgres', 'redis', 'clickhouse'],
          description: 'redis is the key-value store (works with Redis clients).',
        },
        version: {
          type: 'string',
          description:
            'Exact version returned by catalog. update: a newer version of the same engine (PostgreSQL within its major version; Valkey and ClickHouse the next catalog version), one restart on one server, a rolling update copies-first on several servers.',
        },
        imageUpdate: {
          type: 'boolean',
          description:
            "update, PostgreSQL only: move from the official image of its version to Opfield's image of the same version, which adds the extensions (data kept, one restart). Only when extensions reports imageUpdateAvailable and the user agreed to the restart.",
        },
        nodeId: {
          type: 'string',
          description: 'Database node ID for create (the first server), add_member, or optional list filter.',
        },
        excludeAppMembers: { type: 'boolean', description: 'list: leave out databases that belong to an app.' },
        appId: { type: 'string', description: 'list: only databases of this app (any environment).' },
        storageSizeGb: {
          type: 'number',
          description: 'Disk in GB, 0.1 to 16384 with at most one decimal place; an update can only grow it.',
        },
        cpuCores: { type: 'number' },
        memoryMb: { type: 'number' },
        swapMb: { type: 'number' },
        tags: { type: 'array', items: { type: 'string' } },
        publishTcp: {
          type: 'boolean',
          description: 'Keep false unless the user explicitly needs external TCP access.',
        },
        publishNativeTcp: { type: 'boolean' },
        publishedPort: { type: 'number' },
        publishedNativePort: { type: 'number' },
        tlsEnabled: { type: 'boolean' },
        acceptPendingStreamLoss: {
          type: 'boolean',
          description:
            'move_to_valkey only: allow the move to drop the pending entries of stream consumer groups (see move_to_valkey_check).',
        },
        allowRestart: {
          type: 'boolean',
          description: 'rotate_certificate only: allow a restart when the engine does not reload the certificate.',
        },
        clickhouseConfigXml: { type: 'string' },
        redisConfig: {
          type: 'object',
          description:
            'Key-value stores only: the full settings object. autoAofRewritePercentage is 1 to 10000 (0 is read as 100: the automatic AOF rewrite is never off). Give the store at least 3x its maxmemory of storage (AOF, its rewrite and a snapshot).',
        },
        postgresConfig: {
          type: 'object',
          description:
            'PostgreSQL only: { maxConnections } from 20 to 10000 (default 100). Changing it recreates the database container.',
        },
        databaseName: { type: 'string' },
        ownerUsername: { type: 'string' },
        targetNodeId: { type: 'string' },
        targetType: { type: 'string', enum: ['container', 'deployment', 'compose_service'] },
        targetResourceId: { type: 'string' },
        environment: {
          type: 'object',
          description:
            'Optional environment variable names for connectionUri, host, port, database, username, and password.',
        },
        replaceExistingEnvironment: { type: 'boolean' },
        targetEnvironment: {
          type: 'object',
          description: 'Complete ordinary-container environment draft when the binding changes it.',
        },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Managed Databases',
    requiredScope: 'databases:view',
    invalidateStores: ['databases', 'containers'],
    historyRetention: { mode: 'summary_only' },
  },
  {
    name: 'manage_docker_migration',
    description:
      'Preflight, start, list, inspect, cancel, retry cleanup, or resolve an Opfield Docker container/deployment migration. Always preflight first and pass its exact fingerprint to start. A migration requires an existing source workload and a distinct target Docker node. list filters by status and nodeId. A migration in needs_attention is resolved by naming the authoritative side (source keeps the original workload, target keeps the migrated one); resolve, cancel, and retry_cleanup need docker:tasks:manage, list and get need docker:tasks.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['preflight', 'start', 'list', 'get', 'cancel', 'retry_cleanup', 'resolve'],
        },
        migrationId: { type: 'string' },
        resource: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['container', 'deployment'] },
            containerName: { type: 'string' },
            deploymentId: { type: 'string' },
          },
          required: ['type'],
        },
        sourceNodeId: { type: 'string' },
        targetNodeId: { type: 'string' },
        keepSource: { type: 'boolean' },
        preflightFingerprint: { type: 'string' },
        authoritativeSide: {
          type: 'string',
          enum: ['source', 'target'],
          description: 'resolve only. The side that keeps serving the workload.',
        },
        status: {
          type: 'string',
          enum: [
            'pending',
            'running',
            'waiting',
            'cancelling',
            'cancelled',
            'completed',
            'failed',
            'cleanup_pending',
            'needs_attention',
          ],
          description: 'list only. Status filter.',
        },
        nodeId: { type: 'string', description: 'list only. Source or target node filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list only. Default: 50' },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Docker Migration',
    requiredScope: 'docker:containers:migrate',
    invalidateStores: ['containers', 'docker-deployments', 'docker-tasks'],
    historyRetention: { mode: 'summary_only' },
  },
  {
    name: 'manage_logging_backend',
    description:
      'Inspect or configure the structured-logging ClickHouse backend. On an empty Opfield installation, enable_local provisions the Opfield-managed local ClickHouse backend before creating logging environments or schemas. Use configure_external only with user-supplied connection details.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['get', 'enable_local', 'configure_external', 'disable'] },
        url: { type: 'string' },
        username: { type: 'string' },
        password: { type: 'string' },
        database: { type: 'string' },
        table: { type: 'string' },
        requestTimeoutMs: { type: 'number' },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Logging Backend',
    requiredScope: 'settings:opfield:view',
    invalidateStores: ['settings', 'logging'],
    historyRetention: { mode: 'summary_only' },
  },
];
