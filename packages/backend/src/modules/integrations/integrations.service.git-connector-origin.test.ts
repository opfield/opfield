// The schema barrel first, in its production order: the per-table modules import each other circularly.
import '@/db/schema/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntegrationsService } from './integrations.service.js';

const STORED = {
  id: 'c-1',
  name: 'Forge',
  baseUrl: 'https://git.example.com',
  enabled: true,
  authMode: 'token',
  username: 'deploy',
  encryptedToken: JSON.stringify({ encryptedKey: 'stored', encryptedDek: 'dek' }),
  tokenLast4: 'ored',
  capabilities: {},
};

function service(provider: 'github' | 'git') {
  const update = vi.fn(() => ({
    set: (values: Record<string, unknown>) => ({
      where: () => ({ returning: async () => [{ ...STORED, provider, ...values }] }),
    }),
  }));
  const invalidateConnector = vi.fn(async () => 0);
  const instance = Object.create(IntegrationsService.prototype) as IntegrationsService;
  Object.assign(instance, {
    db: { update },
    auditService: { log: vi.fn() },
    gitLabUserCredentials: { invalidateConnector },
    cryptoService: { encryptString: (value: string) => ({ encryptedKey: value, encryptedDek: 'dek' }) },
    getConnectorRow: vi.fn(async () => ({ ...STORED, provider })),
    listAllowlistRows: vi.fn(async () => []),
    emitConnector: vi.fn(),
  });
  return { instance, update, invalidateConnector };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Git and GitHub connector address changes', () => {
  it('need the token again for another host and call nothing before it is given', async () => {
    const outbound = vi.spyOn(globalThis, 'fetch');
    for (const provider of ['github', 'git'] as const) {
      const { instance, update, invalidateConnector } = service(provider);
      await expect(
        instance.updateGitConnector(provider, 'c-1', { baseUrl: 'https://git.other.example' }, 'user-1')
      ).rejects.toMatchObject({ statusCode: 400, code: 'CREDENTIAL_REENTRY_REQUIRED' });
      expect(update).not.toHaveBeenCalled();
      expect(invalidateConnector).not.toHaveBeenCalled();
    }
    expect(outbound).not.toHaveBeenCalled();
  });

  it('move to another host with a new token and retire the personal tokens of the old host', async () => {
    const { instance, update, invalidateConnector } = service('git');
    await instance.updateGitConnector(
      'git',
      'c-1',
      { baseUrl: 'https://git.other.example', token: 'new-token' },
      'user-1'
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(invalidateConnector).toHaveBeenCalledWith('c-1');
  });

  it('keep the saved token for other changes and a path on the same host', async () => {
    const { instance, update, invalidateConnector } = service('git');
    await instance.updateGitConnector(
      'git',
      'c-1',
      { name: 'Forge 2', baseUrl: 'https://git.example.com/scm/' },
      'user-1'
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(invalidateConnector).not.toHaveBeenCalled();
  });
});
