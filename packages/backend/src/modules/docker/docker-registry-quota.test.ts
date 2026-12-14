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
