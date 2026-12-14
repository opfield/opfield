import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@/middleware/error-handler.js';
import { RelayRegistryService } from '@/services/relay-registry.service.js';
import {
  DEFAULT_REGISTRY_OWNER_QUOTA_BYTES,
  DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES,
  DockerInternalRegistryService,
  registryQuotaOwner,
} from './docker-registry-internal.service.js';
import { measureRepositoryStoredBytes } from './docker-registry-maintenance.js';

const GiB = 1024 * 1024 * 1024;

function registry(usage: Record<string, number>) {
  const store = {
    initialize: vi.fn(async () => {}),
    getState: vi.fn(async () => ({ status: 'ready', writable: true, maintenancePhase: 'idle', lastError: null })),
    registryUsageBytes: vi.fn(async (repository: string, owner: string) => ({
      repositoryBytes: usage[repository] ?? 0,
      ownerBytes: Object.entries(usage)
        .filter(([name]) => name === owner || name.startsWith(`${owner}/`))
        .reduce((sum, [, bytes]) => sum + bytes, 0),
    })),
  };
  const tokenService = {
    issueToken: vi.fn(() => ({
      token: 'token',
      accessToken: 'token',
      expiresIn: 30,
      issuedAt: new Date().toISOString(),
    })),
  };
  const service = new DockerInternalRegistryService(
    {} as never,
    tokenService as never,
    { log: vi.fn(async () => {}) } as never,
    store as never
  );
  return { service, tokenService, store };
}

function push(repository: string) {
  const grant = { repository, actions: ['pull', 'push'] as Array<'pull' | 'push'> };
  return { subject: 'builder:node:build:1', requested: [grant], allowed: [grant] };
}

describe('internal registry quotas', () => {
  it('refuses a push grant for a repository that holds its quota', async () => {
    const { service, tokenService } = registry({ 'gateway/builds/source-1': DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES });

    await expect(service.issueToken(push('gateway/builds/source-1'))).rejects.toMatchObject({
      statusCode: 507,
      code: 'INTERNAL_REGISTRY_QUOTA_EXCEEDED',
      details: expect.objectContaining({ scope: 'repository' }),
    });
    expect(tokenService.issueToken).not.toHaveBeenCalled();
  });

  it("refuses a push grant when the owner's repositories together hold the owner quota", async () => {
    const perService = Math.ceil(DEFAULT_REGISTRY_OWNER_QUOTA_BYTES / 5);
    const usage = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`gateway/builds/source-1/service-${index}`, perService])
    );
    const { service } = registry(usage);

    await expect(service.issueToken(push('gateway/builds/source-1/service-new'))).rejects.toMatchObject({
      code: 'INTERNAL_REGISTRY_QUOTA_EXCEEDED',
      details: expect.objectContaining({ scope: 'owner', owner: 'gateway/builds/source-1' }),
    });
  });

  it("does not count another owner's repositories", async () => {
    const { service, tokenService } = registry({ 'gateway/builds/source-2': DEFAULT_REGISTRY_OWNER_QUOTA_BYTES });

    await expect(service.issueToken(push('gateway/builds/source-1'))).resolves.toMatchObject({ token: 'token' });
    expect(tokenService.issueToken).toHaveBeenCalledTimes(1);
  });

  it('keeps pull grants for a repository at its quota', async () => {
    const { service, store } = registry({ 'gateway/builds/source-1': 10 * DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES });
    const grant = { repository: 'gateway/builds/source-1', actions: ['pull'] as Array<'pull' | 'push'> };

    await expect(
      service.issueToken({ subject: 'runtime', requested: [grant], allowed: [grant] })
    ).resolves.toBeTruthy();
    expect(store.registryUsageBytes).not.toHaveBeenCalled();
  });

  it('applies quotas given to it and none when they are zero', async () => {
    const { service } = registry({ 'team/app': 2 * GiB });

    await expect(service.assertWriteQuota(['team/app'], { repositoryBytes: GiB, ownerBytes: 0 })).rejects.toMatchObject(
      {
        code: 'INTERNAL_REGISTRY_QUOTA_EXCEEDED',
      }
    );
    await expect(
      service.assertWriteQuota(['team/app'], { repositoryBytes: 0, ownerBytes: 0 })
    ).resolves.toBeUndefined();
  });

  it('names the owner a repository counts against', () => {
    expect(registryQuotaOwner('gateway/builds/source-1')).toBe('gateway/builds/source-1');
    expect(registryQuotaOwner('gateway/builds/source-1/web')).toBe('gateway/builds/source-1');
    expect(registryQuotaOwner('gateway/promotion/abc/1700000000')).toBe('gateway/promotion/abc');
    expect(registryQuotaOwner('team/app')).toBe('team');
    expect(registryQuotaOwner('app')).toBe('app');
  });
});

describe('registry binding sync when a repository holds its quota', () => {
  it('renews the binding for pulls only and keeps the other bindings of the node', async () => {
    const bindings = [
      {
        id: 'b1',
        nodeId: 'node-1',
        role: 'mirror',
        repository: 'gateway/promotion/abc/1',
        actions: ['pull', 'push'],
        contextKind: 'container',
        contextId: 'container:1',
        generation: 1,
        status: 'active',
      },
      {
        id: 'b2',
        nodeId: 'node-1',
        role: 'mirror',
        repository: 'gateway/promotion/def/1',
        actions: ['pull', 'push'],
        contextKind: 'container',
        contextId: 'container:2',
        generation: 1,
        status: 'active',
      },
    ];
    const db = {
      select: () => ({ from: () => ({ where: async () => bindings }) }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    };
    const dispatch = { sendDockerRegistryBindings: vi.fn(async () => ({ success: true })) };
    const internalRegistry = {
      issueToken: vi.fn(async (input: { requested: Array<{ repository: string; actions: string[] }> }) => {
        const grant = input.requested[0]!;
        if (grant.repository === 'gateway/promotion/abc/1' && grant.actions.includes('push')) {
          throw new AppError(507, 'INTERNAL_REGISTRY_QUOTA_EXCEEDED', 'quota');
        }
        return {
          token: `${grant.repository}:${grant.actions.join('+')}`,
          issuedAt: new Date().toISOString(),
          expiresIn: 30,
        };
      }),
    };
    const relayRegistry = new RelayRegistryService(
      db as never,
      { ensureInternalRegistryRoutes: vi.fn(async () => undefined), revokeOwner: vi.fn() } as never,
      dispatch as never,
      internalRegistry as never
    );

    await relayRegistry.syncNode('node-1');

    const [, desired] = dispatch.sendDockerRegistryBindings.mock.calls[0] as unknown as [
      string,
      Array<{ bindingId: string; authorization: string }>,
    ];
    expect(desired.map((entry) => [entry.bindingId, entry.authorization])).toEqual([
      ['b1', 'Bearer gateway/promotion/abc/1:pull'],
      ['b2', 'Bearer gateway/promotion/def/1:pull+push'],
    ]);
  });
});

describe('internal registry quotas for images pushed from outside Opfield', () => {
  function measured(
    sizes: Record<string, number>,
    options: { recorded?: Record<string, number>; complete?: boolean; fail?: boolean } = {}
  ) {
    const context = registry(options.recorded ?? {});
    const executor = {
      listRepositories: vi.fn(async () => {
        if (options.fail) throw new Error('registry unavailable');
        return Object.keys(sizes);
      }),
      repositoryStoredBytes: vi.fn(async (repository: string) => ({
        bytes: sizes[repository] ?? 0,
        complete: options.complete ?? true,
      })),
    };
    context.service.setExecutor(executor as never);
    return { ...context, executor };
  }

  it('refuses a push grant for a repository whose pushed images hold its quota', async () => {
    const { service, tokenService } = measured({ 'team/app': DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES });

    await expect(service.issueToken(push('team/app'))).rejects.toMatchObject({
      statusCode: 507,
      code: 'INTERNAL_REGISTRY_QUOTA_EXCEEDED',
      details: expect.objectContaining({ scope: 'repository', usedBytes: DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES }),
    });
    expect(tokenService.issueToken).not.toHaveBeenCalled();
  });

  it('issues a push grant while the pushed images are under the quota', async () => {
    const { service, tokenService } = measured({ 'team/app': DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES - 1 });

    await expect(service.issueToken(push('team/app'))).resolves.toMatchObject({ token: 'token' });
    expect(tokenService.issueToken).toHaveBeenCalledTimes(1);
  });

  it("refuses a push to a new repository when the owner's pushed images hold the owner quota", async () => {
    const perRepository = Math.ceil(DEFAULT_REGISTRY_OWNER_QUOTA_BYTES / 4);
    const { service, executor } = measured({
      'team/a': perRepository,
      'team/b': perRepository,
      'team/c': perRepository,
      'team/d': perRepository,
      'other/app': DEFAULT_REGISTRY_OWNER_QUOTA_BYTES,
    });

    await expect(service.issueToken(push('team/new'))).rejects.toMatchObject({
      details: expect.objectContaining({ scope: 'owner', owner: 'team' }),
    });
    expect(executor.repositoryStoredBytes).not.toHaveBeenCalledWith('other/app');
  });

  it('measures a repository once for grants issued close together', async () => {
    const { service, executor } = measured({ 'team/app': GiB });

    await service.issueToken(push('team/app'));
    await service.issueToken(push('team/app'));

    expect(executor.listRepositories).toHaveBeenCalledTimes(1);
    expect(executor.repositoryStoredBytes).toHaveBeenCalledTimes(1);
  });

  it('uses the recorded build artifacts when the registry cannot be measured', async () => {
    const { service } = measured(
      {},
      { fail: true, recorded: { 'gateway/builds/source-1': DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES } }
    );

    await expect(service.issueToken(push('gateway/builds/source-1'))).rejects.toMatchObject({
      code: 'INTERNAL_REGISTRY_QUOTA_EXCEEDED',
    });
  });

  it('keeps the recorded build artifacts when only part of the registry could be measured', async () => {
    const { service } = measured(
      { 'gateway/builds/source-1': GiB },
      { complete: false, recorded: { 'gateway/builds/source-1': DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES } }
    );

    await expect(service.issueToken(push('gateway/builds/source-1'))).rejects.toMatchObject({
      details: expect.objectContaining({ usedBytes: DEFAULT_REGISTRY_REPOSITORY_QUOTA_BYTES }),
    });
  });
});

describe('measuring what a repository holds', () => {
  const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;

  function source(manifests: Record<string, { digest: string; body: unknown }>, tags: string[]) {
    const getManifest = vi.fn(async (reference: string) => {
      const manifest = manifests[reference] ?? Object.values(manifests).find((entry) => entry.digest === reference);
      if (!manifest) return null;
      return { digest: manifest.digest, size: 100, body: manifest.body };
    });
    return { listTags: vi.fn(async () => tags), getManifest };
  }

  it('counts a layer two images share once', async () => {
    const shared = { digest: digest(10), size: 1000 };
    const measuredSource = source(
      {
        v1: { digest: digest(1), body: { config: { digest: digest(2), size: 10 }, layers: [shared] } },
        v2: {
          digest: digest(3),
          body: { config: { digest: digest(4), size: 10 }, layers: [shared, { digest: digest(11), size: 500 }] },
        },
        latest: { digest: digest(3), body: {} },
      },
      ['v1', 'v2', 'latest']
    );

    await expect(measureRepositoryStoredBytes(measuredSource)).resolves.toEqual({
      // Two manifests (100 each), two configs, the shared layer once and the second image's own layer.
      bytes: 200 + 20 + 1000 + 500,
      complete: true,
    });
  });

  it('counts the images an index names and skips layers kept elsewhere', async () => {
    const measuredSource = source(
      {
        multi: {
          digest: digest(1),
          body: {
            manifests: [
              { digest: digest(2), size: 100 },
              { digest: digest(3), size: 100 },
            ],
          },
        },
        amd64: {
          digest: digest(2),
          body: { config: { digest: digest(4), size: 10 }, layers: [{ digest: digest(6), size: 700 }] },
        },
        arm64: {
          digest: digest(3),
          body: {
            config: { digest: digest(5), size: 10 },
            layers: [
              { digest: digest(7), size: 300 },
              { digest: digest(8), size: 9000, urls: ['https://example.invalid/layer'] },
            ],
          },
        },
      },
      ['multi']
    );

    await expect(measureRepositoryStoredBytes(measuredSource)).resolves.toEqual({
      bytes: 300 + 20 + 700 + 300,
      complete: true,
    });
  });

  it('reports a lower bound when a manifest cannot be read', async () => {
    const measuredSource = source(
      { v1: { digest: digest(1), body: { config: { digest: digest(2), size: 10 }, layers: [] } } },
      ['v1', 'v2']
    );
    measuredSource.getManifest.mockImplementation(async (reference: string) => {
      if (reference === 'v2') throw new Error('registry error');
      return { digest: digest(1), size: 100, body: { config: { digest: digest(2), size: 10 }, layers: [] } };
    });

    await expect(measureRepositoryStoredBytes(measuredSource)).resolves.toEqual({ bytes: 110, complete: false });
  });
});
