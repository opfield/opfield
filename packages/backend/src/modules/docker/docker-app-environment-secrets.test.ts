import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { container, TOKENS } from '@/container.js';
import { LEGACY_LABEL_PREFIX } from '@/lib/legacy-compat.js';
import { executeDockerTool } from '@/modules/ai/ai.docker-tools.js';
import { AppEnvLayerService, type EnvironmentLayer, layerDigest } from '@/modules/apps/app-env-layer.js';
import { AuditService } from '@/modules/audit/audit.service.js';
import type { User } from '@/types.js';
import { DockerManagementService } from './docker.service.js';
import { openDockerContainerArchiveExport } from './docker-container-archive-operations.js';
import { getContainerEnv } from './docker-env-operations.js';
import { DockerMigrationDispatchAdapter } from './docker-migration-dispatch.js';
import { DockerSecretService } from './docker-secret.service.js';

// get_docker_container also names the container's Git source, which is read from the database.
vi.mock('./docker-source-build-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./docker-source-build-state.js')>()),
  readContainerGitSource: vi.fn().mockResolvedValue(null),
}));

const NODE_ID = '11111111-1111-4111-8111-111111111111';
const DEPLOYMENT_ID = '22222222-2222-4222-8222-222222222222';
const COMPOSE_PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const ENVIRONMENT_ID = '44444444-4444-4444-8444-444444444444';
const API_KEY = 'environment-api-key-123';
/** Short enough that the rollout evidence would not redact it as a likely credential on its own. */
const API_PIN = 'Zq7xPw';

const vars = { LOG_LEVEL: 'debug' };
const secrets = { API_KEY, API_PIN };
const layer: EnvironmentLayer = {
  environmentId: ENVIRONMENT_ID,
  vars,
  secrets,
  keys: ['API_KEY', 'API_PIN', 'LOG_LEVEL'],
  digest: layerDigest(vars, secrets),
};

/** The app environment every workload below received: a container, a deployment and a Compose project. */
const received = new Set([
  `container\u0000${NODE_ID}:web`,
  `deployment\u0000${DEPLOYMENT_ID}`,
  `compose\u0000${COMPOSE_PROJECT_ID}`,
]);
const layers = {
  appliedState: vi.fn(async (kind: string, ownerKey: string) =>
    received.has(`${kind}\u0000${ownerKey}`)
      ? { environmentId: ENVIRONMENT_ID, appliedKeys: layer.keys, appliedDigest: layer.digest }
      : null
  ),
  resolveLayer: vi.fn(async () => layer),
};

/** No secrets of their own: what is masked below comes from the app environment. */
const secretService = {
  getSecretKeys: vi.fn(async () => new Set<string>()),
  getDecryptedMap: vi.fn(async () => ({})),
  getUserDecryptedMap: vi.fn(async () => ({ OWN_SECRET: 'own-value' })),
  list: vi.fn(async (_nodeId: string, _name: string, _reveal: boolean, includeManaged = false) =>
    includeManaged ? [{ key: 'OWN_SECRET' }, { key: 'DATABASE_URL' }] : [{ key: 'OWN_SECRET' }]
  ),
};

const containerInspect = () => ({
  Id: 'web-id',
  Name: '/web',
  Config: { Labels: {}, Env: [`API_KEY=${API_KEY}`, `API_PIN=${API_PIN}`, 'LOG_LEVEL=debug', 'MODE=prod'] },
});
const slotInspect = () => ({
  Id: 'slot-id',
  Name: '/api-blue',
  Config: {
    Labels: {
      [`${LEGACY_LABEL_PREFIX}deployment.managed`]: 'true',
      [`${LEGACY_LABEL_PREFIX}deployment.id`]: DEPLOYMENT_ID,
    },
    Env: [`API_KEY=${API_KEY}`, 'LOG_LEVEL=debug', 'MODE=prod'],
  },
});
/** A Compose service gets environment secrets interpolated, here also inside another variable. */
const composeInspect = () => ({
  Id: 'compose-id',
  Name: '/shop-api-1',
  Config: {
    Labels: { [`${LEGACY_LABEL_PREFIX}compose.project-id`]: COMPOSE_PROJECT_ID, 'com.docker.compose.project': 'shop' },
    Env: [`API_KEY=${API_KEY}`, `UPSTREAM=https://shop:${API_KEY}@api.example`, 'MODE=prod'],
  },
});

/** The real inspect and masking over a node that answers with `inspect`. */
function dockerWith(inspect: Record<string, unknown>) {
  return {
    secretService,
    validateDockerNode: vi.fn().mockResolvedValue(undefined),
    nodeDispatch: { sendDockerContainerCommand: vi.fn().mockResolvedValue({ success: true }) },
    parseResult: () => structuredClone(inspect),
    decorateContainerDetailSnapshot: vi.fn(async (_nodeId: string, data: Record<string, unknown>) => ({
      ...data,
      scopeResourceId: 'web-resource',
    })),
    inspectContainer: DockerManagementService.prototype.inspectContainer,
    maskSecretEnv: DockerManagementService.prototype.maskSecretEnv,
  };
}

function user(scopes: string[]): User {
  return { id: 'user-1', isBlocked: false, scopes } as User;
}

interface ArchiveExportArgs {
  environment: Record<string, string>;
  secrets: Record<string, string>;
  secretKeys: string[];
  includeSecrets: boolean;
}

/** What the export hands the archive writer for the container `web`. */
async function exportArchive(includeSecrets: boolean): Promise<ArchiveExportArgs> {
  const executeDockerArchive = vi.fn(async () => ({ filename: 'web.ofca', stream: new ReadableStream() }));
  container.registerInstance(TOKENS.CommercialEdition, { executeDockerArchive } as never);
  container.registerInstance(DockerManagementService, {
    inspectContainer: vi.fn(async () => ({ ...containerInspect(), scopeResourceId: 'web-resource' })),
    getContainerEnv: vi.fn(async () => ['MODE=prod']),
  } as never);
  container.registerInstance(DockerSecretService, secretService as never);
  container.registerInstance(DockerMigrationDispatchAdapter, {} as never);
  container.registerInstance(AuditService, { log: vi.fn().mockResolvedValue(undefined) } as never);
  const resource = `${NODE_ID}/web-resource`;
  const exported = await openDockerContainerArchiveExport({
    nodeId: NODE_ID,
    containerId: 'web-id',
    query: { includeWritableLayer: true, imageMode: 'registry', includeEnvironment: true, includeSecrets } as never,
    actorScopes: [`docker:containers:environment:${resource}`, `docker:containers:secrets:${resource}`],
    userId: 'user-1',
  });
  await exported.stream.cancel();
  return (executeDockerArchive.mock.calls[0] as unknown as [string, ArchiveExportArgs])[1];
}

beforeEach(() => {
  container.registerInstance(AppEnvLayerService, layers as never);
});

afterEach(() => {
  container.reset();
  vi.clearAllMocks();
});

describe('app environment secrets a workload received', () => {
  it('are masked in a container inspect, its environment variables are not', async () => {
    const data = await dockerWith(containerInspect()).inspectContainer(NODE_ID, 'web-id');
    expect(data.Config.Env).toEqual(['API_KEY=********', 'API_PIN=********', 'LOG_LEVEL=debug', 'MODE=prod']);
  });

  it('are masked in a deployment slot inspect', async () => {
    const data = await dockerWith(slotInspect()).inspectContainer(NODE_ID, 'slot-id');
    expect(data.Config.Env).toEqual(['API_KEY=********', 'LOG_LEVEL=debug', 'MODE=prod']);
  });

  it('are masked in a Compose service inspect, also where interpolated into another variable', async () => {
    const data = await dockerWith(composeInspect()).inspectContainer(NODE_ID, 'compose-id');
    expect(data.Config.Env).toEqual(['API_KEY=********', 'UPSTREAM=********', 'MODE=prod']);
  });

  it('are masked in a replica inspect with the logical workload they belong to', async () => {
    const replica = { ...containerInspect(), Name: '/opfield-replica-7' };
    const data = await DockerManagementService.prototype.maskSecretEnv.call(dockerWith(replica), replica, [
      { nodeId: NODE_ID, containerName: 'web' },
    ]);
    expect(data.Config.Env).toEqual(['API_KEY=********', 'API_PIN=********', 'LOG_LEVEL=debug', 'MODE=prod']);
  });

  it('are masked over MCP get_docker_container', async () => {
    const docker = dockerWith(containerInspect());
    const context = { dockerService: docker, ensureToolScope: vi.fn(), ensureToolScopeForResource: vi.fn() } as never;
    const resource = `${NODE_ID}/web-resource`;
    const result = (await executeDockerTool(
      context,
      user([
        `docker:containers:view:${resource}`,
        `docker:containers:environment:${resource}`,
        `docker:containers:secrets:${resource}`,
      ]),
      'get_docker_container',
      { nodeId: NODE_ID, containerId: 'web-id' }
    )) as { Config: { Env: string[] } };
    expect(result.Config.Env).toEqual(['API_KEY=********', 'API_PIN=********', 'LOG_LEVEL=debug', 'MODE=prod']);
  });

  it('are left out of the env route of a deployment slot', async () => {
    const env = await getContainerEnv(
      {
        nodeDispatch: { sendDockerContainerCommand: vi.fn().mockResolvedValue({ success: true }) } as never,
        secretService: secretService as never,
        parseResult: () => slotInspect(),
      },
      NODE_ID,
      'slot-id'
    );
    expect(env).toEqual(['LOG_LEVEL=debug', 'MODE=prod']);
  });

  it('are left out of a stored env that copied them, while an own value under the same key stays', async () => {
    const env = await getContainerEnv(
      {
        nodeDispatch: { sendDockerContainerCommand: vi.fn().mockResolvedValue({ success: true }) } as never,
        secretService: secretService as never,
        environmentService: {
          getDecryptedMap: vi.fn(async () => ({ API_KEY, API_PIN: 'own-pin', MODE: 'prod' })),
        } as never,
        parseResult: () => containerInspect(),
      },
      NODE_ID,
      'web-id'
    );
    expect(env).toEqual(['API_PIN=own-pin', 'MODE=prod']);
  });

  it('are redacted from the evidence of a failed rollout, with or without the container inspect', async () => {
    const logs = { success: true, detail: JSON.stringify([`pin ${API_PIN} rejected`, 'listening on 3000']) };
    const evidence = (inspect: { success: boolean; detail?: string; error?: string }) =>
      DockerManagementService.prototype.getContainerFailureDiagnostics.call(
        {
          secretService,
          environmentService: { getDecryptedMap: vi.fn(async () => ({})) },
          nodeDispatch: {
            sendDockerContainerCommand: vi.fn().mockResolvedValue(inspect),
            sendDockerLogsCommand: vi.fn().mockResolvedValue(logs),
          },
          parseResult: (result: never) => (DockerManagementService.prototype as any).parseResult.call({}, result),
        } as never,
        NODE_ID,
        'web-id',
        'web'
      );

    const withInspect = await evidence({
      success: true,
      detail: JSON.stringify({ ...containerInspect(), State: { Status: 'running', ExitCode: 0 }, RestartCount: 0 }),
    });
    expect(withInspect).toContain('listening on 3000');
    expect(withInspect).not.toContain(API_PIN);

    const withoutInspect = await evidence({ success: false, error: 'inspect timed out' });
    expect(withoutInspect).toContain('listening on 3000');
    expect(withoutInspect).not.toContain(API_PIN);
  });

  it('leave the captured layer of an archive exported without secrets, with the link credentials', async () => {
    const args = await exportArchive(false);
    expect(args.includeSecrets).toBe(false);
    expect([...args.secretKeys].sort()).toEqual(['API_KEY', 'API_PIN', 'DATABASE_URL', 'OWN_SECRET']);
    expect(args.secrets).toEqual({});
  });

  it('stay out of an archive exported with secrets, which carries the own secrets in its manifest only', async () => {
    const args = await exportArchive(true);
    // The layer is committed without any secret the container runs with.
    expect(args.includeSecrets).toBe(false);
    expect([...args.secretKeys].sort()).toEqual(['API_KEY', 'API_PIN', 'DATABASE_URL', 'OWN_SECRET']);
    // The manifest gets the container's own secrets and its own environment, neither the link's nor the app's.
    expect(args.secrets).toEqual({ OWN_SECRET: 'own-value' });
    expect(args.environment).toEqual({ MODE: 'prod' });
  });
});
