import { describe, expect, it, vi } from 'vitest';
import { DockerRegistryService, mayUseRegistryCredentials } from './docker-registry.service.js';

const REGISTRY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function registryRow(id: string) {
  return { id, scope: 'global', nodeId: null, url: 'https://registry.example.com' };
}

function registryService(rows: Array<ReturnType<typeof registryRow>>) {
  const db = { select: () => ({ from: () => ({ where: async () => rows }) }) };
  const service = new DockerRegistryService(db as never, {} as never, {} as never, {} as never);
  const internals = service as unknown as Record<string, unknown>;
  internals.getRegistryRow = vi.fn(async (id: string) => registryRow(id));
  internals.resolveMappedRegistryId = vi.fn(async () => REGISTRY);
  const authCandidate = vi.fn(async (row: { id: string; url: string }) => ({
    registryId: row.id,
    url: row.url,
    auth: 'encoded',
  }));
  internals.authCandidateFromRegistry = authCandidate;
  return { service, authCandidate };
}

describe('registry credentials use', () => {
  it('lets work without a caller and callers granted the registry use its credentials', () => {
    expect(mayUseRegistryCredentials({}, REGISTRY)).toBe(true);
    expect(mayUseRegistryCredentials({ actorScopes: ['docker:registries:view'] }, REGISTRY)).toBe(true);
    expect(mayUseRegistryCredentials({ actorScopes: [`docker:registries:view:${REGISTRY}`] }, REGISTRY)).toBe(true);
    expect(mayUseRegistryCredentials({ actorScopes: [`docker:registries:view:${OTHER}`] }, REGISTRY)).toBe(false);
    expect(mayUseRegistryCredentials({ actorScopes: ['docker:images:pull'] }, REGISTRY)).toBe(false);
  });

  it('refuses a pull with a selected registry the caller is not granted', async () => {
    const { service, authCandidate } = registryService([]);
    await expect(
      service.getAuthForPull(REGISTRY, 'node-1', { actorScopes: ['docker:images:pull'] })
    ).rejects.toMatchObject({ statusCode: 403, code: 'REGISTRY_USE_FORBIDDEN' });
    expect(authCandidate).not.toHaveBeenCalled();

    await expect(
      service.getAuthForPull(REGISTRY, 'node-1', { actorScopes: [`docker:registries:view:${REGISTRY}`] })
    ).resolves.toMatchObject({ registryId: REGISTRY });
  });

  it('leaves ungranted registries out when choosing credentials for an image by its host', async () => {
    const { service, authCandidate } = registryService([registryRow(REGISTRY), registryRow(OTHER)]);

    await expect(
      service.resolveAuthCandidatesForImagePull('node-1', 'registry.example.com/team/app:1', undefined, {
        actorScopes: [`docker:registries:view:${OTHER}`],
      })
    ).resolves.toEqual([expect.objectContaining({ registryId: OTHER })]);
    expect(authCandidate).not.toHaveBeenCalledWith(expect.objectContaining({ id: REGISTRY }));

    await expect(
      service.resolveAuthCandidatesForImagePull('node-1', 'registry.example.com/team/app:1')
    ).resolves.toEqual([
      expect.objectContaining({ registryId: REGISTRY }),
      expect.objectContaining({ registryId: OTHER }),
    ]);
  });
});
