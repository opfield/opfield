import { INTERNAL_DOCS } from './ai.docs.js';
import type { AIToolDefinition } from './ai.types.js';

export const CONTROL_AI_TOOLS: AIToolDefinition[] = [
  // ── Maintenance and Control Plane ──
  {
    name: 'get_license_status',
    description: 'Read Opfield license status, tier, installation ID, expiry, grace state, and masked key metadata.',
    parameters: { type: 'object', properties: {} },
    destructive: false,
    category: 'Maintenance',
    requiredScope: 'license:view',
    invalidateStores: [],
  },
  {
    name: 'manage_license',
    description:
      'Manage the Opfield license. operation must be one of activate, activate_module, check, or clear. activate requires licenseKey and then installs the licensed module; activate_module retries only the module installation.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['activate', 'activate_module', 'check', 'clear'],
          description: 'License operation to perform.',
        },
        licenseKey: { type: 'string', description: 'License key for activate.' },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Maintenance',
    requiredScope: 'license:manage',
    invalidateStores: ['settings'],
  },
  {
    name: 'get_cloud_status',
    description:
      'Read whether this Opfield installation is connected to a cloud account: not_connected, connected (account email, portal URL, connected since, socket online/connecting/reconnecting with the last error) or disconnected_by_account (when and why), plus the 5 latest requests the account sent over the link.',
    parameters: { type: 'object', properties: {} },
    destructive: false,
    category: 'Maintenance',
    requiredScope: 'license:view',
    invalidateStores: [],
  },
  {
    name: 'manage_cloud',
    description:
      'Connect this Opfield installation to a cloud account or disconnect it. operation must be connect, disconnect or set_remote_management. connect requires code, the single-use CLD-XXXX-XXXX code from the installation\'s page in the cloud account (valid 10 minutes): ask the user to copy it there. Connecting again with a code from another account switches accounts and replaces the previous connection. disconnect revokes the connection at the account and forgets it here; when the account cannot be reached it is forgotten here anyway and the result carries a warning. set_remote_management requires enabled: it turns "Allow remote management" on or off (off by default; a managed cloud VM is always managed by the cloud and has no switch). Reads (state, logs, services, update status) need no switch.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['connect', 'disconnect', 'set_remote_management'],
          description: 'Cloud operation to perform.',
        },
        enabled: {
          type: 'boolean',
          description:
            'For set_remote_management: whether the cloud account may create node enrolment tokens, start Opfield updates and issue first-admin setup codes.',
        },
        code: { type: 'string', description: 'Connection code for connect, for example CLD-7K3M-Q9TX.' },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Maintenance',
    requiredScope: 'license:manage',
    invalidateStores: ['settings'],
  },
  {
    name: 'manage_housekeeping',
    description:
      'Read or manage housekeeping. operation: get_config, get_stats, get_history, update_config, or run. update_config requires config.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['get_config', 'get_stats', 'get_history', 'update_config', 'run'],
          description: 'Housekeeping operation to perform.',
        },
        config: {
          type: 'object',
          description:
            'Partial housekeeping config for update_config, validated like PUT /housekeeping/config (retention periods, cronExpression, enabled categories; operationHistory {enabled, retentionDays} prunes finished Docker tasks, builds, compose, availability and hosting operations; oauthCleanup {enabled} purges expired OAuth grants and client registrations that never completed an authorization; expiredTokens {enabled, retentionDays (0-365, default 7, 0 removes at once)} removes API and inference tokens that many days after they expired; inferenceUsage {enabled, retentionDays (35-3650, default 90)} removes settled inference requests, attempts and usage records older than that (lifetime totals are kept) plus old provider quota readings; buildLogs {enabled, retentionDays (default 30), maxSizeBytes (default 2 GiB)} removes the logs of old finished builds and the oldest ones while all build logs exceed the size, never the newest 3 builds of a source; hostFiles {enabled} removes leftovers of interrupted work on the Opfield host; orphanedVolumes.retentionDays (default 3) applies only to anonymous volumes of containers Opfield created, other unused volumes are only reported). get_stats also returns diskUsage: the Opfield host disks, Postgres size and largest tables, Redis memory and AOF size, and container log sizes (apparent file sizes); and dockerImages broken down into opfieldHost, connectors and per Docker node removableNow (the next run removes it) and waiting (with nextRemovableAt).',
        },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Maintenance',
    requiredScope: 'housekeeping:view',
    invalidateStores: ['settings'],
  },
  {
    name: 'manage_opfield_diagnostics',
    description:
      "Read the state of Opfield itself, the control plane (for managed nodes use get_node and manage_node). operation: snapshot (now: Opfield's host CPU, memory, load and data-volume disk, where host.cpuCount and host.cpuPercent cover the CPUs Opfield may use (kernelCpuCount is the kernel's count) and host.memoryScope says whether memory is the container cgroup limit (cgroup) or the kernel's view (kernel, as inside an LXC); the backend process memory, CPU and event-loop delay; Postgres and Redis reachability, latency, connection pool, size and long queries; the stack containers such as app, postgres, redis, relay and registry with state, health, restarts, CPU and memory; failing background jobs; API latency and 5xx), history (one-minute samples kept 48 hours: from/to as ISO or durations such as 6h or 1d, default the last 6 hours; metrics as dotted paths like host.cpuPercent, requests.p95Ms, postgres.poolWaiting or containers.postgres.memoryBytes, see availableMetrics; returns avg and max per step, stepMinutes defaults to at most 120 points), requests (per-route counts, p95 and 5xx over the last minutes, up to 60), jobs (every background job: last run, duration, last error, failures in a row), or logs (lines of one Opfield container, newest last: source app (default), update (the last Opfield update run), or a stack service such as postgres, redis, relay or registry; since/until as ISO or durations, default the last hour; level is the minimum (error, warn, info, debug); text, context and requestId filter app lines; limit up to 1000, default 200; needs diagnostics:logs).",
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['snapshot', 'history', 'requests', 'jobs', 'logs'],
          description: 'Diagnostics operation to perform.',
        },
        from: { type: 'string', description: 'history: start, ISO 8601 or a duration before now such as 6h.' },
        to: { type: 'string', description: 'history: end, ISO 8601 or a duration before now; default now.' },
        metrics: {
          type: 'array',
          items: { type: 'string' },
          description: 'history: dotted metric paths; default a compact overview set.',
        },
        stepMinutes: { type: 'number', description: 'history: minutes per point.' },
        minutes: { type: 'number', description: 'requests: how many recent minutes, 1 to 60 (default 15).' },
        source: {
          type: 'string',
          description: 'logs: app (default), update, or a stack service name such as postgres, redis, relay, registry.',
        },
        since: { type: 'string', description: 'logs: start, ISO 8601 or a duration before now such as 30m.' },
        until: { type: 'string', description: 'logs: end, ISO 8601 or a duration before now.' },
        level: {
          type: 'string',
          enum: ['error', 'warn', 'info', 'debug'],
          description: 'logs: minimum level.',
        },
        text: { type: 'string', description: 'logs: case-insensitive text to find.' },
        context: { type: 'string', description: 'logs: app component (the logger context), such as UpdateService.' },
        requestId: { type: 'string', description: 'logs: lines of one API request.' },
        limit: { type: 'number', description: 'logs: most lines to return, up to 1000 (default 200).' },
      },
      required: ['operation'],
    },
    destructive: false,
    category: 'Maintenance',
    requiredScope: 'diagnostics:view',
    invalidateStores: [],
  },
  {
    name: 'manage_configuration_export',
    description:
      'Export this Opfield installation for a move to another host, and tell nodes the new address. operation: estimate (sizes of the database, Opfield files, internal registry and managed logs, and what the new host keeps instead), export (passphrase of at least 12 characters, includeRegistry, includeLogs: returns a one-time link valid 15 minutes and a curl command that saves the encrypted .opfield-export file; the database snapshot is consistent and nothing stops; the file holds the master key, every CA key and all secrets, so keep it and the passphrase apart), progress (exportId), move_status (the address nodes were told and which nodes keep it), announce_move (address host:port nodes and relays switch to once this installation stays unreachable for 10 minutes and the restored one answers; tell them before shutting this one down), withdraw_move. A restore runs in the setup wizard of a fresh installation or with install.sh --restore, not through this tool.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['estimate', 'export', 'progress', 'move_status', 'announce_move', 'withdraw_move'],
          description: 'Configuration export operation to perform.',
        },
        passphrase: { type: 'string', description: 'export: passphrase that encrypts the file (12+ characters).' },
        includeRegistry: { type: 'boolean', description: 'export: include the internal registry images.' },
        includeLogs: { type: 'boolean', description: 'export: include the logs of the Opfield-managed ClickHouse.' },
        exportId: { type: 'string', description: 'progress: the export to report.' },
        address: { type: 'string', description: 'announce_move: host:port of the new Opfield (default port 9443).' },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Maintenance',
    requiredScope: 'admin:system',
    invalidateStores: [],
  },
  {
    name: 'get_opfield_settings',
    description:
      'Read every Opfield settings section: sign-in methods, password policy and MFA grace, OIDC provisioning and provider, SMTP (secrets masked), logging backend, MCP server, web TLS transport, general settings (public URL, update channel, relay tuning, features), network security, outbound webhook policy, and environment settings with their defaults.',
    parameters: { type: 'object', properties: {} },
    destructive: false,
    category: 'Maintenance',
    requiredScope: 'settings:opfield:view',
    invalidateStores: [],
  },
  {
    name: 'update_opfield_settings',
    description:
      'Update Opfield settings exactly like the Settings UI. Pass only fields to change. SMTP, the OIDC provider (oidc, oidcProviderAction), the public URL, and relaxing OIDC verified-email enforcement require admin:system. smtp.testRecipient sends a test email; enabling password or email-code sign-in requires verified SMTP; enabling OIDC sign-in requires a configured provider; turning a sign-in method off is refused (LAST_ADMIN_SIGN_IN) when no administrator could sign in afterwards. environmentSettings patches the environment (limits/timeouts) settings.',
    parameters: {
      type: 'object',
      properties: {
        oidcAutoCreateUsers: { type: 'boolean' },
        oidcDefaultGroupId: { type: 'string', description: 'Default permission group UUID for auto-created users.' },
        oidcRequireVerifiedEmail: { type: 'boolean' },
        oauthExtendedCallbackCompatibility: { type: 'boolean' },
        mfaExistingSessionGracePeriodDays: {
          type: 'number',
          description: 'Days (0-7) existing sessions may continue before newly required MFA is enforced.',
        },
        methods: {
          type: 'object',
          properties: {
            oidc: { type: 'boolean' },
            password: { type: 'boolean' },
            emailOtp: { type: 'boolean' },
            passkeyLogin: { type: 'boolean' },
          },
          additionalProperties: false,
          description: 'Enabled sign-in methods.',
        },
        passwordPolicy: {
          type: 'object',
          properties: {
            minLength: { type: 'number' },
            maxLength: { type: 'number' },
            requireUppercase: { type: 'boolean' },
            requireLowercase: { type: 'boolean' },
            requireDigit: { type: 'boolean' },
            requireSymbol: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        smtp: {
          type: 'object',
          properties: {
            host: { type: 'string' },
            port: { type: 'number' },
            tlsMode: { type: 'string', enum: ['starttls', 'tls'] },
            username: { type: 'string' },
            password: { type: 'string', description: 'Omit to keep the saved password.' },
            senderName: { type: 'string' },
            senderEmail: { type: 'string' },
            testRecipient: { type: 'string', description: 'Send a test email to this address after saving.' },
            testEmailKind: {
              type: 'string',
              enum: ['smtp_configuration', 'password_setup', 'password_reset', 'email_otp'],
            },
          },
          required: ['host', 'port', 'tlsMode', 'username', 'senderName', 'senderEmail'],
          additionalProperties: false,
          description: 'SMTP server used for sign-in emails. Requires admin:system unless unchanged.',
        },
        smtpTransport: {
          type: 'string',
          enum: ['smtp', 'cloud'],
          description:
            'Managed installations with Opfield Cloud email (smtp.cloud.available): "smtp" uses your own SMTP, "cloud" goes back to the cloud email. Requires admin:system.',
        },
        mailTest: {
          type: 'object',
          properties: {
            recipient: { type: 'string' },
            kind: { type: 'string', enum: ['smtp_configuration', 'password_setup', 'password_reset', 'email_otp'] },
          },
          required: ['recipient'],
          additionalProperties: false,
          description:
            'Sends a test email through the transport in use (cloud email or saved SMTP) without saving SMTP.',
        },
        oidc: {
          type: 'object',
          properties: {
            issuer: { type: 'string' },
            clientId: { type: 'string' },
            clientSecret: { type: 'string', description: 'Omit to keep the saved client secret.' },
            redirectUri: { type: 'string' },
            scopes: { type: 'string' },
            displayName: {
              type: ['string', 'null'],
              description:
                'Name on the sign-in button ("Sign in with <name>"); null or empty shows "Sign in with SSO". Omit to keep it.',
            },
            secondFactorAcrValues: {
              type: 'array',
              items: { type: 'string' },
              description:
                'acr values of the ID token that prove a second factor, for groups with require2fa (at most 10). Ignored for the Opfield account, which proves it with urn:opfield:acr:mfa. Omit to keep them; [] clears.',
            },
            secondFactorAmrValues: {
              type: 'array',
              items: { type: 'string' },
              description:
                'amr values of the ID token that prove a second factor (any one, e.g. "mfa"). Omit to keep them; [] clears.',
            },
            trustProviderSecondFactor: {
              type: 'boolean',
              description:
                'Accept a sign-in through this provider for groups with require2fa when the ID token proves no second factor. Off for a new provider, on for one saved by an earlier release; ignored for the Opfield account. Omit to keep it.',
            },
          },
          required: ['issuer', 'clientId', 'redirectUri'],
          additionalProperties: false,
          description:
            'OIDC/SSO identity provider. Requires admin:system. Another issuer is refused (LAST_ADMIN_SIGN_IN) when no administrator could sign in afterwards. Editing the "Opfield account" provider is allowed on every installation, managed ones included; another issuer or client ID makes it the customer\'s own provider.',
        },
        oidcProviderAction: {
          type: 'string',
          enum: ['remove', 'opfield_account', 'cancel_opfield_account'],
          description:
            'Requires admin:system; not together with oidc. remove: removes the OIDC provider and turns OIDC sign-in off. opfield_account: Use Opfield account for sign-in on an installation connected to Opfield Cloud (opfieldAccountSignIn.available in get_opfield_settings, otherwise 409 OPFIELD_ACCOUNT_CLIENT_MISSING): with a client from the cloud (opfieldAccountSignIn.clientIssued) it brings back the "Opfield account" provider and turns OIDC sign-in on at once; without one it asks the Opfield account for a client (needs the public URL, PUBLIC_URL_REQUIRED otherwise) and opfieldAccountSignIn.pendingRequest shows the wait until the account answers and the provider is set up with OIDC sign-in on. Asking again does not add a request. cancel_opfield_account withdraws the pending request. Changes after which no administrator could sign in are refused (LAST_ADMIN_SIGN_IN).',
        },
        logging: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['disabled', 'local', 'external'] },
            url: { type: 'string' },
            username: { type: 'string' },
            password: { type: 'string' },
            database: { type: 'string' },
            table: { type: 'string' },
            requestTimeoutMs: { type: 'number' },
          },
          required: ['mode'],
          additionalProperties: false,
          description: 'Structured-logging ClickHouse backend.',
        },
        webTlsEnabled: {
          type: 'boolean',
          description: 'Serve the web UI over TLS; changing it restarts the Opfield web runtime.',
        },
        mcpServerEnabled: { type: 'boolean' },
        mcpExtendedCompatibility: {
          type: 'boolean',
          description:
            'Return every OAuth-scoped MCP tool in the initial tools/list response. Enabled by default; disable only for harnesses that load every tool schema into context and exhaust it, because they may then be unable to use some Opfield tools.',
        },
        generalSettings: {
          type: 'object',
          description:
            "Partial general settings: publicUrl, updateChannel, hideExternalBranding, autoAssignCreatedResourcePermissions, sendInvitationOnUserCreate (email the account invitation to every created user; off by default), file limits, grpcPublicTarget, grpcLocalIp, relayAutoRecovery, relay tuning, shutdown deadlines, relayGrantTtlHours, relayPolicyLeaseHours (lifetime of the signed policy pushed to a relay, 1-168 hours, default 72), features. On a managed cloud installation publicUrl, grpcPublicTarget and grpcLocalIp are the cloud's: changing them answers 409 CLOUD_MANAGED (resubmitting them unchanged is fine).",
        },
        networkSecurity: { type: 'object' },
        outboundWebhookPolicy: { type: 'object' },
        environmentSettings: {
          type: 'object',
          description: 'Partial environment settings patch, validated like PATCH /settings/environment.',
        },
      },
      additionalProperties: false,
    },
    destructive: true,
    category: 'Maintenance',
    requiredScope: 'settings:opfield:edit',
    invalidateStores: ['settings'],
  },
  {
    name: 'manage_system_updates',
    description:
      'Read or manage Opfield, Relay Pool, and daemon updates. Operations: get_opfield_status, check_opfield, get_opfield_release_notes, list_opfield_release_notes (every release between the current and the available version), perform_opfield_update, proceed_opfield_update (stop waiting for running operations), acknowledge_opfield_update_failure, perform_relay_update (version relay.latestVersion of get_opfield_status; when it equals relay.currentVersion it updates only the relays behind the Relay Pool to its release), abandon_relay_update (end a stuck or paused Relay Pool update), list_daemon_updates (each node with lastUpdateError when its last update failed), check_daemon_updates, update_daemon (refused for a minute after the same release failed on the node; waits up to 30 minutes for long tasks running on the node, then for its lease peers, unless now is true). Mutating operations require explicit approval unless the user bypass mode allows it.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'get_opfield_status',
            'check_opfield',
            'get_opfield_release_notes',
            'list_opfield_release_notes',
            'perform_opfield_update',
            'proceed_opfield_update',
            'acknowledge_opfield_update_failure',
            'perform_relay_update',
            'abandon_relay_update',
            'list_daemon_updates',
            'check_daemon_updates',
            'update_daemon',
          ],
          description: 'System update operation to perform.',
        },
        version: {
          type: 'string',
          description: 'Version for get_opfield_release_notes, perform_opfield_update, or perform_relay_update.',
        },
        nodeId: { type: 'string', description: 'Daemon node UUID for update_daemon.' },
        now: {
          type: 'boolean',
          description:
            'update_daemon: update without waiting for the long tasks running on the node (backups, image builds, Docker migrations, image pulls, container actions, storage copies, container archive transfers); they may fail; it does not wait for the lease peers of the node either. Also ends the wait of an update that already waits for them. Only after the user confirmed it.',
        },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Maintenance',
    requiredScope: 'admin:update',
    invalidateStores: ['settings', 'nodes'],
  },
  {
    name: 'get_audit_log',
    description:
      'Query the audit log like the Administration audit view. view entries (default) returns paginated entries; users returns the actors present in the log for filtering; export returns every matching entry (requires the audit export license feature). Filters apply to entries and export.',
    parameters: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['entries', 'users', 'export'], description: 'Default: entries.' },
        action: { type: 'string', description: 'Filter by action name' },
        actions: { type: 'array', items: { type: 'string' }, description: 'Filter by any of these actions' },
        resourceType: { type: 'string', description: 'Filter by resource type' },
        resourceTypes: { type: 'array', items: { type: 'string' }, description: 'Filter by any resource type' },
        userIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter by actor user UUIDs; "system" matches system entries',
        },
        excludedActions: { type: 'array', items: { type: 'string' } },
        excludedResourceTypes: { type: 'array', items: { type: 'string' } },
        from: { type: 'string', description: 'ISO 8601 start time' },
        to: { type: 'string', description: 'ISO 8601 end time' },
        page: { type: 'number', description: 'Page number (default: 1)' },
        limit: { type: 'number', description: 'Items per page (default: 50)' },
      },
      additionalProperties: false,
    },
    destructive: false,
    category: 'Administration',
    requiredScope: 'admin:audit',
    invalidateStores: [],
  },
  {
    name: 'manage_system_alerts',
    description:
      "List Opfield's system alerts about certificates (expiry warnings, CA expiry, revocations) or dismiss one by alertId (an unknown alertId answers ALERT_NOT_FOUND). Operations: list, dismiss. For Opfield's own health use manage_opfield_diagnostics; for configurable alerts use list_alert_rules.",
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['list', 'dismiss'] },
        alertId: { type: 'string', description: 'Alert ID for dismiss' },
      },
      required: ['operation'],
    },
    destructive: true,
    category: 'Administration',
    requiredScope: 'admin:alerts',
    invalidateStores: [],
  },
  {
    name: 'get_dashboard_stats',
    description:
      'Get dashboard statistics: counts of CAs, certificates, ingress routes, SSL certs, nodes, and expiring items.',
    parameters: {
      type: 'object',
      properties: {
        showSystem: {
          type: 'boolean',
          description: 'Include Opfield system certificates in the counts (requires admin:details:certificates).',
        },
      },
      additionalProperties: false,
    },
    destructive: false,
    category: 'Administration',
    requiredScope: 'ai:workspace:use',
    invalidateStores: [],
  },
  // ── Permission Groups ──
  {
    name: 'list_groups',
    description: 'List all permission groups with their scopes, member counts, and inheritance info.',
    parameters: { type: 'object', properties: {} },
    destructive: false,
    category: 'Administration',
    requiredScope: 'admin:groups',
    invalidateStores: [],
  },
  {
    name: 'create_group',
    description: 'Create a new permission group with specific scopes. Can optionally inherit from a parent group.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group name (e.g., "cert-operator")' },
        description: { type: 'string', description: 'Optional description' },
        scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of scope strings (e.g., ["cert:read", "cert:issue"])',
        },
        parentId: { type: 'string', description: 'Optional parent group UUID to inherit scopes from' },
        folderId: { type: ['string', 'null'], description: 'Optional group folder UUID.' },
        require2fa: {
          type: 'boolean',
          description:
            'Require a second factor for members of this group: a local authenticator app or passkey for password and email-code sign-in; for OIDC sign-in the ID token must prove one (the Opfield account always; another provider per its secondFactorAcrValues/secondFactorAmrValues unless trustProviderSecondFactor), otherwise the sign-in is refused.',
        },
      },
      required: ['name', 'scopes'],
      additionalProperties: false,
    },
    destructive: true,
    category: 'Administration',
    requiredScope: 'admin:groups',
    invalidateStores: ['groups'],
  },
  {
    name: 'update_group',
    description: 'Update a permission group. Built-in groups cannot be modified.',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group UUID' },
        name: { type: 'string', description: 'New group name' },
        description: { type: 'string', description: 'New description' },
        scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'New scopes array (replaces existing)',
        },
        parentId: {
          type: ['string', 'null'],
          description: 'New parent group UUID, or null to remove inheritance',
        },
        require2fa: {
          type: 'boolean',
          description:
            'Require a second factor for members of this group: a local authenticator app or passkey for password and email-code sign-in; for OIDC sign-in the ID token must prove one (the Opfield account always; another provider per its secondFactorAcrValues/secondFactorAmrValues unless trustProviderSecondFactor), otherwise the sign-in is refused.',
        },
      },
      required: ['groupId'],
      additionalProperties: false,
    },
    destructive: true,
    category: 'Administration',
    requiredScope: 'admin:groups',
    invalidateStores: ['groups'],
  },
  {
    name: 'delete_group',
    description: 'Delete a permission group. Cannot delete built-in groups or groups with assigned users.',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string', description: 'Group UUID to delete' },
      },
      required: ['groupId'],
    },
    destructive: true,
    category: 'Administration',
    requiredScope: 'admin:groups',
    invalidateStores: ['groups'],
  },
  // ── User lifecycle ──
  {
    name: 'manage_user',
    description:
      'Administer another user account like the Administration > Users page. Operations: set_auth_method (password or email_otp emails onboarding and needs verified SMTP), rename (local accounts only), reset_avatar, send_password_link (setup or reset link for password users; at most 3 of each kind per user per hour, the setup link sent when the user was created or switched to password included, then 429 PASSWORD_SETUP_RATE_LIMITED or PASSWORD_RESET_RATE_LIMITED with retryAfterSeconds), send_invitation (emails the one-time "an account was created for you" invitation; only while the user has never signed in and was not invited yet; needs verified SMTP and the public URL), list_sessions, revoke_session, revoke_all_sessions (also revokes their API tokens, OAuth grants, inference keys and route sign-ins), list_tokens (their API tokens, OAuth grants and inference keys, without secrets), revoke_token (one of them, by tokenKind and tokenId from list_tokens), reset_mfa (admin:system; also ends their sessions and revokes their tokens and grants), list_deleted and restore (admin:system; a restored account stays blocked until unblocked with set_user_blocked). Group membership, blocking, deletion, and additional permissions use update_user_role, set_user_blocked, delete_user, and set_user_additional_permissions. Your own password, MFA, passkeys, sessions, and impersonation stay in the browser.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'set_auth_method',
            'rename',
            'reset_avatar',
            'send_password_link',
            'send_invitation',
            'list_sessions',
            'revoke_session',
            'revoke_all_sessions',
            'list_tokens',
            'revoke_token',
            'reset_mfa',
            'list_deleted',
            'restore',
          ],
          description: 'User administration operation to perform.',
        },
        userId: { type: 'string', description: 'Target user UUID (every operation except list_deleted).' },
        authMethod: {
          type: 'string',
          enum: ['oidc', 'password', 'email_otp'],
          description: 'New sign-in method for set_auth_method.',
        },
        name: { type: 'string', description: 'New display name for rename.' },
        sessionId: { type: 'string', description: 'Public session ID from list_sessions for revoke_session.' },
        tokenKind: {
          type: 'string',
          enum: ['api_token', 'oauth_grant', 'inference_token'],
          description: 'Kind of the token from list_tokens for revoke_token.',
        },
        tokenId: { type: 'string', description: 'Token or grant ID from list_tokens for revoke_token.' },
        groupIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Permission groups for restore; omit to restore the previous memberships.',
        },
      },
      required: ['operation'],
      additionalProperties: false,
    },
    destructive: true,
    category: 'Administration',
    requiredScope: 'admin:users',
    invalidateStores: ['users'],
  },
  // ── Node lifecycle ──
  {
    name: 'manage_node',
    description:
      'Operate on one daemon node like the node page. Operations: update (displayName, appearanceColor, serviceAddresses or legacy serviceAddress/secondaryServiceAddress, confirmDomainDnsUpdate, builderSettings; each field needs the same node permission as the UI), regenerate_enrollment_token (only for a node that never enrolled; needs nodes:manage, or nodes:create for a node you created; display the new token and opfieldCertSha256 and give the installCommands entry for the target the host can reach), health_history, monitoring_history, daemon_logs (buffered daemon log lines), and nginx_logs (recent access/error lines for the ingress routes on an nginx node).',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'update',
            'regenerate_enrollment_token',
            'health_history',
            'monitoring_history',
            'daemon_logs',
            'nginx_logs',
          ],
          description: 'Node operation to perform.',
        },
        nodeId: { type: 'string', description: 'Node UUID' },
        displayName: { type: ['string', 'null'], description: 'update: display name, or null to clear.' },
        appearanceColor: {
          type: ['string', 'null'],
          enum: ['blue', 'red', 'green', 'yellow', 'purple', 'pink', 'orange', null],
          description: 'update: node color, or null to clear.',
        },
        serviceAddresses: {
          type: 'array',
          items: { type: 'string' },
          description: 'update: advertised service addresses (IP addresses or hostnames).',
        },
        serviceAddress: { type: ['string', 'null'], description: 'update: legacy primary service address.' },
        secondaryServiceAddress: {
          type: ['string', 'null'],
          description: 'update: legacy secondary service address (nginx nodes).',
        },
        confirmDomainDnsUpdate: {
          type: 'boolean',
          description: 'update: also move assigned domain DNS targets to the new nginx address (domains:edit).',
        },
        builderSettings: {
          type: 'object',
          properties: {
            parallelism: { type: 'number' },
            timeoutMinutes: { type: 'number' },
          },
          required: ['parallelism', 'timeoutMinutes'],
          additionalProperties: false,
          description: 'update: Build Worker settings (builder nodes, nodes:manage).',
        },
        levels: {
          type: 'array',
          items: { type: 'string' },
          description: 'daemon_logs: keep only these levels (for example ["warn","error"]).',
        },
        statuses: {
          type: 'array',
          items: { type: 'string', enum: ['2xx', '3xx', '4xx', '5xx', 'error'] },
          description: 'nginx_logs: keep only these status classes or error-log lines.',
        },
        search: { type: 'string', description: 'daemon_logs/nginx_logs: case-insensitive text filter.' },
        limit: { type: 'number', description: 'daemon_logs/nginx_logs: maximum lines returned (default and max 300).' },
      },
      required: ['operation', 'nodeId'],
      additionalProperties: false,
    },
    destructive: true,
    category: 'Nodes',
    requiredScope: 'nodes:details',
    invalidateStores: ['nodes'],
  },
  // ── Relay Pool ──
  {
    name: 'manage_relay_pool',
    description:
      'Inspect and operate the Relay Pool like Settings > Relay. Operations: get (pool and local relay health, instances with policyTrust, certificate, health.lastError, assignments, and availabilityLeaseSigning: the key Availability lease manifests are signed with, whether it is still in verification, and how many reporting daemons and relays do not trust it; settings:opfield:view), local_policy_trust_status (policy signing trust of the local relay as seen by automatic recovery; settings:opfield:view), retry_recovery (retry local relay recovery), rebalance (stage a rebalance of relay assignments), drain_instance (stop placing new sessions on a relay; confirm: true required), resume_instance (undo a drain), force_disconnect_instance (drop every session on a relay; confirm: true required), renew_certificate (renew the server and admin certificates of a remote relay now instead of waiting for automatic renewal 60 days before expiry), reenroll_instance (single-use re-enrollment token for an enrolled remote relay whose policy trust is locked out; confirm: true required; returns installCommands pinned to the pool relay version with --version; give the user the installCommands entry (curl or wget) for the target the relay host can reach and the token expiry, and do not drop --version), set_witness_hosting (allowed: true|false; whether availability witnesses of databases and storage on several servers may run on the relay; get shows the witnessHosting of each instance: allowed, protected_needs_opt_in (a protected relay whose owner has not allowed database witnesses in its local config), not_reported or disabled, and its witnesses with set, purpose, role and status), set_trust_class (trustClass: own|third_party; who runs the relay: every relay is own until an admin marks it third_party, and workload endpoints are not placed on a third-party relay; the local relay is always own; get shows trustClass per instance), set_service_port (servicePort 1-65535; moves a ready or draining remote relay to another TCP port in the background and returns at once: Opfield drains it and waits for its streams to move to other relays, its supervisor restarts it on the port and moves it back to the previous port when it does not come up, daemons get the new endpoint, then it returns to the pool; follow it with get: the instance shows portChange (state draining or moving) until servicePort is the new port, or portChange.state failed with error; open the new port in the firewall and port forward of the relay host first; get shows servicePortChange per instance: available, update_required (update the Relay Pool first), protected (change it on the host with setup-relay-node.sh --service-port) or unsupported (the local relay); 409 RELAY_ENDPOINT_IN_USE when another relay uses the address and port). Mutations require admin:system. Relay updates use manage_system_updates; relay tuning uses update_opfield_settings generalSettings.relay.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'get',
            'local_policy_trust_status',
            'retry_recovery',
            'rebalance',
            'drain_instance',
            'resume_instance',
            'force_disconnect_instance',
            'renew_certificate',
            'reenroll_instance',
            'set_witness_hosting',
            'set_trust_class',
            'set_service_port',
          ],
          description: 'Relay Pool operation to perform.',
        },
        instanceId: { type: 'string', description: 'Relay instance UUID for instance operations.' },
        allowed: {
          type: 'boolean',
          description: 'set_witness_hosting only: allow availability witnesses on the relay.',
        },
        trustClass: {
          type: 'string',
          enum: ['own', 'third_party'],
          description:
            "set_trust_class only: who runs the relay. own (Opfield's operator, the default) or third_party (workload endpoints are not placed there).",
        },
        servicePort: {
          type: 'integer',
          minimum: 1,
          maximum: 65535,
          description: 'set_service_port only: the TCP port the relay listens on from now on.',
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true for drain_instance, force_disconnect_instance, and reenroll_instance.',
        },
      },
      required: ['operation'],
      additionalProperties: false,
    },
    destructive: true,
    category: 'Maintenance',
    requiredScope: 'settings:opfield:view',
    invalidateStores: ['settings', 'nodes'],
  },
  {
    name: 'set_resource_pin',
    description:
      "Set whether a readable resource is pinned to the current browser session's Dashboard or Sidebar. This is a local UI preference, not a server-side resource mutation. Resolve the resource with find_resource first; Docker pins also require nodeId, nodeSlug, and name. This tool is unavailable to MCP clients.",
    parameters: {
      type: 'object',
      properties: {
        resourceType: {
          type: 'string',
          enum: ['node', 'proxy_host', 'database', 'docker_container', 'docker_deployment'],
        },
        resourceId: { type: 'string', description: 'Opfield resource ID to pin or unpin.' },
        target: { type: 'string', enum: ['dashboard', 'sidebar'] },
        pinned: { type: 'boolean', description: 'True pins the resource; false removes only this placement.' },
        nodeId: { type: 'string', description: 'Required when resourceType is a Docker container or deployment.' },
        nodeSlug: { type: 'string', description: 'Required when resourceType is a Docker container or deployment.' },
        name: { type: 'string', description: 'Required when resourceType is a Docker container or deployment.' },
        scopeResourceId: { type: 'string', description: 'Optional stable Docker access identity.' },
      },
      required: ['resourceType', 'resourceId', 'target', 'pinned'],
    },
    destructive: false,
    category: 'Dashboard',
    requiredScope: 'ai:workspace:use',
    invalidateStores: [],
  },
  {
    name: 'open_node_enrollment',
    description:
      "Open the concrete Opfield node-enrollment flow in the user's current AI Workspace. Use only after the user has chosen to add an Opfield-managed node. This is a client-side setup handoff, not a blocker and not a resource mutation by itself.",
    parameters: {
      type: 'object',
      properties: {},
    },
    destructive: false,
    category: 'Setup',
    requiredScope: 'ai:workspace:use',
    invalidateStores: [],
  },
  {
    name: 'open_connector_setup',
    description:
      "Open the concrete add-connector flow in the user's current AI Workspace. Use only after the user has chosen a connector type for a missing prerequisite. Never open the Finalize Setup checklist for this. Use gitlab for a GitLab instance, github for an account-wide GitHub connection, git for a generic Git host, cloudflare for DNS, or ssh for an external server. Include a known generic Git host or repository only when the user already supplied it. This is a client-side setup handoff, not a blocker and not a resource mutation by itself.",
    parameters: {
      type: 'object',
      properties: {
        connector: {
          type: 'string',
          enum: ['cloudflare', 'gitlab', 'github', 'git', 'ssh'],
          description: 'The connector form to open.',
        },
        baseUrl: {
          type: 'string',
          description: 'Optional known provider or Git-host base URL to prefill.',
        },
        repositoryUrl: {
          type: 'string',
          description: 'Optional known repository URL to prefill for generic Git.',
        },
        host: {
          type: 'string',
          description: 'Optional known external SSH host to prefill.',
        },
      },
      required: ['connector'],
    },
    destructive: false,
    category: 'Setup',
    requiredScope: 'ai:workspace:use',
    invalidateStores: [],
  },

  // ── Ask Question ──
  {
    name: 'ask_question',
    description:
      "Ask the user a clarifying question before proceeding. Use this only when a material requirement is unclear, ambiguous, or missing and cannot be inferred from context, tool results, or a standard default. Never use this tool to confirm or approve an action the user already requested; Opfield's approval UI handles policy-required confirmations. Do not ask when there is exactly one valid applicable option or the user asked you to choose automatically/use defaults. You can provide options for the user to pick from, allow free text input, or both.",
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question to ask the user' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Short option label' },
              description: { type: 'string', description: 'Optional longer description' },
            },
            required: ['label'],
          },
          description: 'Optional list of choices for the user to pick from',
        },
        allowFreeText: {
          type: 'boolean',
          description:
            'Whether to also show a free text input (default: true if no options, false if options provided)',
        },
      },
      required: ['question'],
    },
    destructive: false,
    category: 'Interaction',
    requiredScope: 'ai:workspace:use',
    invalidateStores: [],
  },

  // ── Internal Documentation ──
  {
    name: 'internal_documentation',
    description:
      'Get detailed internal documentation about a specific topic in this system. Use this whenever you need deeper knowledge about how something works, what fields mean, or what the correct workflow is. Topics: discovery, pki, ssl, proxy, pages, domains, ingress-groups, apps, access-lists, access-sign-in, templates, acme, users, audit, siem, nginx, nodes, hosting (VMs from cloud and Proxmox accounts), relays, housekeeping, permissions, docker, availability, databases, storage, storage-migration, postgres, redis (key-value stores), logging, folders, node-files, sandbox, conversations, ai-settings, status-page, api, opfield-settings, licensing-updates, inference, gitlab, integrations (GitHub, generic Git, external SSH), notifications, overview, installation, authentication, cloudflare, docker-registries, clickhouse, troubleshooting.',
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          enum: Object.keys(INTERNAL_DOCS),
          description: 'The topic to get documentation about',
        },
      },
      required: ['topic'],
    },
    destructive: false,
    category: 'Documentation',
    requiredScope: 'ai:workspace:use',
    invalidateStores: [],
    historyRetention: { mode: 'persistent_context', maxBytes: 32000 },
  },
  {
    name: 'read_opfield_documentation',
    description:
      'Read Opfield internal operational documentation through remote MCP. Start with topic "overview": what Opfield is, how it differs from a single-host Docker panel, and which topic and tools cover each area. Topic access is filtered by the OAuth token scopes; general MCP workflow topics remain available to every authenticated MCP connection.',
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          enum: Object.keys(INTERNAL_DOCS),
          description: 'Opfield documentation topic to read.',
        },
      },
      required: ['topic'],
      additionalProperties: false,
    },
    destructive: false,
    category: 'Documentation',
    requiredScope: 'mcp:use',
    invalidateStores: [],
    historyRetention: { mode: 'never_full' },
    mcpOnly: true,
  },
];
