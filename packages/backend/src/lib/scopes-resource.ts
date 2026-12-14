import { GIT_SCOPABLE } from './scopes-git.js';

export const FOLDER_CREATION_SCOPES = [
  'domains:create',
  'proxy:create',
  'pages:create',
  'nodes:create',
  'databases:create',
  'storage:create',
  'ssl:cert:issue',
  'logs:environments:create',
  'logs:schemas:create',
  'docker:containers:create',
  'docker:compose:create',
  'docker:networks:create',
  'docker:volumes:create',
  'docker:images:pull',
  'apps:create',
  'acl:create',
] as const;

/**
 * The scope that manages each section's folder tree, taking a folder qualifier: `<scope>:folder/<id>` manages the
 * folder's subfolders and the placement of items in them, never the folder itself or the top level. Most sections
 * have no scope of their own for this: whoever edits the section manages its folders. A Docker folder grant covers
 * the subtree in that folder's own Docker list. Hosting snapshot folders are not listed: they are qualified by their
 * hosting resource.
 */
export const FOLDER_MANAGE_SCOPES = [
  'domains:edit',
  'proxy:edit',
  'ssl:cert:issue',
  'pki:ca:edit',
  'pki:cert:folders:manage',
  'pki:templates:edit',
  'proxy:templates:manage',
  'nodes:manage',
  'admin:users',
  'admin:groups',
  'docker:folders:manage',
  'storage:edit',
  'databases:edit',
  'pages:edit',
  'logs:environments:edit',
  'logs:schemas:edit',
  'apps:edit',
  'notifications:alerts:manage',
  'notifications:webhooks:manage',
  'acl:edit',
] as const;

/**
 * Folder management scopes that manage nothing but folders: their folder grants cover subfolders only and never
 * expand to the resources inside. `pki:templates:edit` takes a folder for folder management only; template edits
 * themselves are not limited to a folder.
 */
export const FOLDER_TREE_ONLY_SCOPES = [
  'pki:cert:folders:manage',
  'pki:templates:edit',
  'docker:folders:manage',
] as const;

export const RESOURCE_SCOPABLE: readonly string[] = [
  'admin:users',
  'admin:groups',
  'admin:users:impersonate',
  ...FOLDER_CREATION_SCOPES,
  // Hosting qualifiers: connector ID for accounts/create/billing, resource ID for VM actions.
  'integrations:hosting:view',
  'integrations:hosting:manage',
  // Git qualifiers: <connectorId>, then GitLab group/<id> or project/<id>, GitHub owner/<id> or repo/<id>
  // (see scopes-git.ts). Connector administration (manage) takes the connector only.
  ...GIT_SCOPABLE,
  'hosting:resources:view',
  'hosting:resources:create',
  'hosting:resources:manage',
  'hosting:snapshots:view',
  'hosting:snapshots:manage',
  'hosting:snapshots:restore',
  'hosting:resources:delete',
  'hosting:billing:view',
  // PKI (CA qualifiers are CA IDs; certificate qualifiers are issuing CA IDs)
  'pki:ca:view',
  'pki:ca:create:intermediate',
  'pki:ca:edit',
  'pki:ca:export',
  'pki:cert:view',
  'pki:cert:issue',
  'pki:cert:revoke',
  'pki:cert:export',
  // Proxy
  'proxy:view',
  'proxy:edit',
  'proxy:delete',
  'proxy:advanced',
  'proxy:unrestricted',
  'proxy:maintenance:bypass',
  'proxy:raw:read',
  'proxy:templates:view',
  'proxy:templates:manage',
  // Pages (all qualifiers are Page Project IDs)
  'pages:view',
  'pages:edit',
  'pages:delete',
  'pages:deploy',
  // Domains
  'domains:view',
  'domains:edit',
  // SSL
  'ssl:cert:view',
  'ssl:cert:renew',
  'ssl:cert:delete',
  // ACL
  'acl:view',
  'acl:edit',
  // Nodes
  'nodes:details',
  'nodes:manage',
  'nodes:config:view',
  'nodes:logs',
  'nodes:console',
  'nodes:files:read',
  'nodes:files:write',
  'nodes:delete',
  // Ingress groups (node folders only)
  'ingress:groups:view',
  'ingress:groups:manage',
  // Apps: `<appId>` or `env/<envId>` (edit and delete: `<appId>` only)
  'apps:view',
  'apps:edit',
  'apps:delete',
  'apps:env:manage',
  'apps:promote',
  'apps:operate',
  // Docker containers
  'docker:containers:view',
  'docker:containers:edit',
  'docker:containers:manage',
  'docker:containers:environment',
  'docker:containers:link',
  'docker:containers:delete',
  'docker:containers:console',
  'docker:containers:files:read',
  'docker:containers:files:write',
  'docker:containers:secrets',
  'docker:containers:webhooks',
  'docker:containers:mounts',
  'docker:availability:manage',
  // Docker Compose Projects
  'docker:compose:view',
  'docker:compose:manage',
  'docker:compose:delete',
  'docker:registries:internal:pull',
  'docker:registries:internal:push',
  // Docker images
  'docker:images:view',
  'docker:images:delete',
  // Docker volumes
  'docker:volumes:view',
  'docker:volumes:edit',
  'docker:volumes:delete',
  'docker:volumes:files:read',
  'docker:volumes:files:write',
  // Docker networks
  'docker:networks:view',
  'docker:networks:edit',
  // Databases
  'databases:view',
  'storage:view',
  'storage:edit',
  'storage:delete',
  'storage:credentials:reveal',
  'storage:iam',
  'storage:objects:read',
  'storage:objects:write',
  'storage:objects:admin',
  'databases:backups:view',
  'databases:backups:manage',
  'databases:backups:run',
  'databases:backups:restore',

  'databases:edit',
  'databases:delete',
  'databases:query:read',
  'databases:query:write',
  'databases:query:admin',
  'databases:credentials:reveal',
  'databases:bind',
  'storage:bind',
  // Logging
  'logs:environments:view',
  'logs:environments:edit',
  'logs:tokens:manage',
  'logs:schemas:view',
  'logs:schemas:edit',
  'logs:read',
  // Notifications: qualifiers are alert rule or webhook IDs (or their folders). Manage on a folder also creates there.
  'notifications:alerts:view',
  'notifications:alerts:manage',
  'notifications:webhooks:view',
  'notifications:webhooks:manage',
  ...FOLDER_TREE_ONLY_SCOPES,
];

/**
 * Resource-scopable permissions that may target a resource folder.
 * Creation targets the destination folder; other actions target its contents.
 * Folder-tree-only permissions (FOLDER_TREE_ONLY_SCOPES) never cover resources: their folder grants cover subfolders only.
 */
export const FOLDER_SCOPABLE: readonly string[] = [
  'admin:users',
  'admin:groups',
  'admin:users:impersonate',
  ...FOLDER_CREATION_SCOPES,
  'docker:networks:view',
  'docker:networks:edit',
  'docker:volumes:view',
  'docker:volumes:edit',
  'docker:volumes:delete',
  'docker:volumes:files:read',
  'docker:volumes:files:write',
  'docker:images:view',
  'docker:images:delete',
  'ssl:cert:view',
  'ssl:cert:renew',
  'ssl:cert:delete',
  // PKI: a CA folder grant covers each root CA in the folder and its intermediates; a certificate
  // folder grant covers the certificates in the folder.
  'pki:ca:view',
  'pki:ca:edit',
  'pki:ca:export',
  'pki:cert:view',
  'pki:cert:revoke',
  'pki:cert:export',
  // Nginx templates
  'proxy:templates:view',
  'proxy:templates:manage',
  // Access lists
  'acl:view',
  'acl:edit',
  // Domains
  'domains:view',
  'domains:edit',
  // Ingress routes
  'proxy:view',
  'proxy:edit',
  'proxy:delete',
  'proxy:advanced',
  'proxy:unrestricted',
  'proxy:maintenance:bypass',
  'proxy:raw:read',
  // Pages
  'pages:view',
  'pages:edit',
  'pages:delete',
  'pages:deploy',
  // Nodes
  'nodes:details',
  'nodes:manage',
  'nodes:config:view',
  'nodes:logs',
  'nodes:console',
  'nodes:files:read',
  'nodes:files:write',
  'nodes:delete',
  // Ingress groups live in node folders; a folder grant covers the groups in it and its subfolders.
  'ingress:groups:view',
  'ingress:groups:manage',
  // Apps: a folder grant of the Apps list covers the apps in it and its subfolders.
  'apps:view',
  'apps:edit',
  'apps:delete',
  'apps:env:manage',
  'apps:promote',
  'apps:operate',
  // Docker containers and deployments
  'docker:containers:view',
  'docker:containers:edit',
  'docker:containers:manage',
  'docker:containers:environment',
  'docker:containers:link',
  'docker:containers:delete',
  'docker:containers:console',
  'docker:containers:files:read',
  'docker:containers:files:write',
  'docker:containers:secrets',
  'docker:containers:webhooks',
  'docker:containers:mounts',
  'docker:availability:manage',
  // Docker Compose Projects
  'docker:compose:view',
  'docker:compose:manage',
  'docker:compose:delete',
  // Databases
  'databases:view',
  'storage:view',
  'storage:edit',
  'storage:delete',
  'storage:credentials:reveal',
  'storage:iam',
  'storage:objects:read',
  'storage:objects:write',
  'storage:objects:admin',
  'databases:backups:view',
  'databases:backups:manage',
  'databases:backups:run',
  'databases:backups:restore',

  'databases:edit',
  'databases:delete',
  'databases:query:read',
  'databases:query:write',
  'databases:query:admin',
  'databases:credentials:reveal',
  'databases:bind',
  'storage:bind',
  // Logging environments and schemas. Ingest tokens and log reading are qualified by the
  // environment ID, so their folder grants resolve through logging environment folders.
  'logs:environments:view',
  'logs:environments:edit',
  'logs:tokens:manage',
  'logs:schemas:view',
  'logs:schemas:edit',
  'logs:read',
  // Notifications: qualifiers are alert rule or webhook IDs (or their folders). Manage on a folder also creates there.
  'notifications:alerts:view',
  'notifications:alerts:manage',
  'notifications:webhooks:view',
  'notifications:webhooks:manage',
  ...FOLDER_TREE_ONLY_SCOPES,
];

/** Folder-scopable permissions that accept only a folder qualifier (`folder/<id>`), never one resource or node. */
export const FOLDER_ONLY_SCOPABLE: readonly string[] = [
  'ingress:groups:view',
  'ingress:groups:manage',
  ...FOLDER_TREE_ONLY_SCOPES,
];
