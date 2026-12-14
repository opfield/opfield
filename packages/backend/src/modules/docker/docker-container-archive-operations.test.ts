import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container, TOKENS } from '@/container.js';
import { dockerContainerFolders } from '@/db/schema/index.js';
import {
  LEGACY_DATABASE_LINK_NETWORK_PREFIX,
  LEGACY_INSTALL_DIR_NAME,
  LEGACY_SECURE_LINK_NETWORK,
} from '@/lib/legacy-compat.js';
import { AuditService } from '@/modules/audit/audit.service.js';
import { DockerManagementService } from './docker.service.js';
import type { OfcaImportResolution } from './docker-container-archive-format.js';
import {
  canImportArchiveContent,
  importDockerContainerArchive,
  planDockerContainerArchiveImport,
} from './docker-container-archive-operations.js';
import { DockerEnvironmentService } from './docker-environment.service.js';
import { type ArchiveImportPlan, DockerMigrationDispatchAdapter } from './docker-migration-dispatch.js';
import { DockerRegistryService } from './docker-registry.service.js';
import { DockerSecretService } from './docker-secret.service.js';

// The destination node takes new services.
vi.mock('@/modules/nodes/service-creation-lock.js', () => ({
  assertNodeAllowsServiceCreation: vi.fn().mockResolvedValue(undefined),
}));

const NODE_ID = '11111111-1111-4111-8111-111111111111';
const FOLDER_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_FOLDER_ID = '33333333-3333-4333-8333-333333333333';

function setup(
  archive: {
    environment?: Record<string, string>;
    secrets?: Record<string, string>;
    networks?: Array<{ name: string; createable: boolean; requiresMapping?: boolean }>;
  } = {}
) {
  // Destination folder lookup of assertDockerCreationAccess: an ordinary container folder. No Git source reserves
  // the imported name.
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: vi
            .fn()
            .mockResolvedValue(table === dockerContainerFolders ? [{ id: FOLDER_ID, isSystem: false }] : []),
        }),
      }),
    }),
  };
  const executeDockerArchive = vi.fn(
    async (
      _operation: string,
      args: { authorizeContents: (value: unknown) => Promise<void>; resolution?: OfcaImportResolution }
    ) => {
      // Like the archive reader, the resolution renames the archive's networks before the contents are authorized.
      const networks = (archive.networks ?? []).map((network) => ({
        ...network,
        name: args.resolution?.networks?.[network.name] ?? network.name,
        createNew: (args.resolution?.createNetworks ?? []).includes(network.name),
      }));
      await args.authorizeContents({ mounts: [], ...archive, networks });
      return {
        containerId: 'container-1',
        containerName: 'imported',
        imageId: 'sha256:image',
        environment: archive.environment ?? {},
        secrets: archive.secrets ?? {},
        createdVolumes: [],
        archiveId: 'archive-1',
      };
    }
  );
  const docker = {
    assertManagedVolumeSelections: vi.fn().mockResolvedValue(undefined),
    registerImportedContainer: vi.fn().mockResolvedValue(undefined),
    registerImportedManagedVolumes: vi.fn().mockResolvedValue(undefined),
    removeContainer: vi.fn().mockResolvedValue(undefined),
  };
  container.registerInstance(TOKENS.DrizzleClient, db as never);
  container.registerInstance(TOKENS.CommercialEdition, { executeDockerArchive } as never);
  container.registerInstance(DockerManagementService, docker as never);
  container.registerInstance(DockerMigrationDispatchAdapter, { cleanupArchiveImport: vi.fn() } as never);
  container.registerInstance(DockerRegistryService, { resolveAuthCandidatesForImagePull: vi.fn() } as never);
  container.registerInstance(DockerEnvironmentService, {
    replace: vi.fn().mockResolvedValue(undefined),
    deleteImported: vi.fn(),
  } as never);
  container.registerInstance(DockerSecretService, {
    replaceImported: vi.fn().mockResolvedValue(undefined),
    deleteImported: vi.fn(),
  } as never);
  container.registerInstance(AuditService, { log: vi.fn().mockResolvedValue(undefined) } as never);
  return { executeDockerArchive, docker };
}

const importInto = (folderId: string | undefined, actorScopes: string[], resolution: OfcaImportResolution = {}) =>
  importDockerContainerArchive({
    nodeId: NODE_ID,
    name: 'imported',
    folderId,
    resolution,
    body: new ReadableStream(),
    actorScopes,
    userId: 'user-1',
  });

afterEach(() => container.reset());

describe('container archive import destination', () => {
  const folderScopes = [
    `docker:containers:create:folder/${FOLDER_ID}`,
    `docker:containers:secrets:folder/${FOLDER_ID}`,
  ];

  it('imports into a folder the user may create in, including the secrets a folder grant covers', async () => {
    const { executeDockerArchive, docker } = setup({ secrets: { TOKEN: 'secret' } });

    await expect(importInto(FOLDER_ID, folderScopes)).resolves.toMatchObject({ containerName: 'imported' });

    expect(executeDockerArchive).toHaveBeenCalledOnce();
    expect(docker.registerImportedContainer).toHaveBeenCalledWith(
      NODE_ID,
      'imported',
      'container-1',
      FOLDER_ID,
      'user-1'
    );
  });

  it('refuses root and other folders for a folder-only creator before reading the archive', async () => {
    const { executeDockerArchive } = setup();

    await expect(importInto(undefined, folderScopes)).rejects.toMatchObject({ statusCode: 403 });
    await expect(importInto(OTHER_FOLDER_ID, folderScopes)).rejects.toMatchObject({ statusCode: 403 });
    expect(executeDockerArchive).not.toHaveBeenCalled();
  });

  it('refuses archive secrets without a secrets grant on the node or the destination folder', async () => {
    const { docker } = setup({ secrets: { TOKEN: 'secret' } });

    await expect(importInto(FOLDER_ID, [`docker:containers:create:folder/${FOLDER_ID}`])).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(docker.registerImportedContainer).not.toHaveBeenCalled();
  });

  it('refuses archive networks a direct create refuses: host, shared namespaces and Opfield-managed networks', async () => {
    const scopes = [`docker:containers:create:${NODE_ID}`, `docker:networks:create:${NODE_ID}`];
    for (const name of [
      'host',
      'container:abc',
      LEGACY_SECURE_LINK_NETWORK,
      `${LEGACY_DATABASE_LINK_NETWORK_PREFIX}0123456789abcdef`,
    ]) {
      const { docker } = setup({ networks: [{ name, createable: true }] });
      await expect(importInto(undefined, scopes)).rejects.toMatchObject({
        statusCode: name.startsWith(`${LEGACY_INSTALL_DIR_NAME}`) ? 409 : 400,
      });
      expect(docker.registerImportedContainer).not.toHaveBeenCalled();
      container.reset();
    }
  });

  it('checks archive content grants on the node or the destination folder only', () => {
    const scope = 'docker:containers:environment';
    expect(canImportArchiveContent([`${scope}:${NODE_ID}`], scope, NODE_ID, undefined)).toBe(true);
    expect(canImportArchiveContent([`${scope}:folder/${FOLDER_ID}`], scope, NODE_ID, FOLDER_ID)).toBe(true);
    expect(canImportArchiveContent([`${scope}:folder/${FOLDER_ID}`], scope, NODE_ID, OTHER_FOLDER_ID)).toBe(false);
    expect(canImportArchiveContent([`${scope}:folder/${FOLDER_ID}`], scope, NODE_ID, undefined)).toBe(false);
  });
});

describe('container archive import of a container that had a link', () => {
  const LINK_NETWORK = 'opfield-link-0123456789abcdef';
  const scopes = [
    `docker:containers:create:${NODE_ID}`,
    `docker:containers:environment:${NODE_ID}`,
    `docker:networks:view:${NODE_ID}`,
    `docker:networks:create:${NODE_ID}`,
  ];
  const archiveNetworks = [
    { name: LINK_NETWORK, createable: false, requiresMapping: true },
    { name: 'app-net', createable: true },
  ];

  /** The daemon's plan: it matches a source network by name, so the link network maps onto itself. */
  async function plan(daemonPlan: Partial<ArchiveImportPlan['resolution']> = {}) {
    container.registerInstance(TOKENS.DrizzleClient, {} as never);
    container.registerInstance(DockerManagementService, { listManagedVolumeOptions: vi.fn(async () => []) } as never);
    container.registerInstance(DockerMigrationDispatchAdapter, {
      planArchiveImport: vi.fn(
        async (): Promise<ArchiveImportPlan> => ({
          networks: [
            { id: 'n1', name: 'app-net', driver: 'bridge', scope: 'local' },
            { id: 'n2', name: 'bridge', driver: 'bridge', scope: 'local' },
            { id: 'n3', name: LINK_NETWORK, driver: 'bridge', scope: 'local' },
            { id: 'n4', name: 'opfield-secure-links', driver: 'bridge', scope: 'local' },
          ],
          volumes: [],
          resolution: {
            networks: { [LINK_NETWORK]: LINK_NETWORK, 'app-net': 'app-net' },
            createNetworks: [],
            volumes: {},
            createVolumes: [],
            ports: {},
            ...daemonPlan,
          },
          conflictingPorts: [],
        })
      ),
    } as never);
    const result = await planDockerContainerArchiveImport(
      NODE_ID,
      { name: 'web', imageReference: 'web:1', networks: archiveNetworks } as never,
      scopes
    );
    container.reset();
    return result;
  }

  it('plans no Opfield-managed network as a target and maps the link network to bridge', async () => {
    const result = await plan();
    expect(result.networks.map((network) => network.name)).toEqual(['app-net', 'bridge']);
    expect(result.resolution.networks).toEqual({ [LINK_NETWORK]: 'bridge', 'app-net': 'app-net' });

    // Where the node has no such network the daemon proposes creating it under the archive's name.
    const created = await plan({ networks: { [LINK_NETWORK]: LINK_NETWORK }, createNetworks: [LINK_NETWORK] });
    expect(created.resolution.networks).toEqual({ [LINK_NETWORK]: 'bridge' });
    expect(created.resolution.createNetworks).toEqual([]);
  });

  it('imports with the planned mapping, also an archive written before secrets left the layer', async () => {
    const { resolution } = await plan();
    const { docker } = setup({ environment: { MODE: 'prod' }, networks: archiveNetworks });

    await expect(importInto(undefined, scopes, resolution)).resolves.toMatchObject({ containerName: 'imported' });
    expect(docker.registerImportedContainer).toHaveBeenCalledOnce();
  });

  it('still refuses an Opfield-managed network chosen as the target', async () => {
    for (const networks of [
      { [LINK_NETWORK]: LINK_NETWORK, 'app-net': 'app-net' },
      { [LINK_NETWORK]: 'bridge', 'app-net': 'opfield-secure-links' },
    ]) {
      const { docker } = setup({ networks: archiveNetworks });
      await expect(importInto(undefined, scopes, { networks })).rejects.toMatchObject({
        statusCode: 409,
        code: 'MANAGED_NETWORK',
      });
      expect(docker.registerImportedContainer).not.toHaveBeenCalled();
      container.reset();
    }
  });
});
