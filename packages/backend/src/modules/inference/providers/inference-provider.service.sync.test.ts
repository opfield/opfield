import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { InferenceCoreClientError } from '../core/inference-core.client.js';
import { CORE_ACCOUNT_METADATA_KEY, CORE_MANAGED_METADATA_KEY } from '../core/inference-core-provider-map.js';
import { InferenceProviderService } from './inference-provider.service.js';

type Row = Record<string, unknown>;

/**
 * Sync of one core-managed account. By default the core's discovery fails, as it does with every account parked.
 */
function harness(
  providerId: 'anthropic' | 'openai',
  core: { parked: boolean; discovery?: boolean },
  status = 'healthy'
) {
  let row: Row = {
    id: 'conn-1',
    providerId,
    authType: 'oauth',
    status,
    healthReason: null,
    lastSyncedAt: new Date(Date.now() - 3_600_000),
    minimumRemainingPercent: 1,
    enabled: true,
    deletedAt: null,
    metadata: { [CORE_MANAGED_METADATA_KEY]: true, [CORE_ACCOUNT_METADATA_KEY]: 'acc-1' },
  };
  const db = {
    query: { inferenceProviderConnections: { findFirst: async () => row } },
    update: () => ({
      set: (values: Row) => ({
        where: async () => {
          row = { ...row, ...values };
        },
      }),
    }),
  };
  const client = {
    listCoreCodexAccounts: vi.fn(async () => [{ id: 'acc-1', needsReauth: core.parked }]),
    coreOauthAccountQuotas: vi.fn(async () => ({
      activeAccountId: 'acc-1',
      quotas: new Map([['acc-1', null]]),
      failures: new Map(),
      reauthRequired: new Set(core.parked ? ['acc-1'] : []),
    })),
    coreProviderLiveModels: vi.fn(async () => {
      if (core.discovery) return [];
      throw new InferenceCoreClientError('Core provider test failed');
    }),
    listCoreProviders: vi.fn(async () => [{ name: providerId }]),
    listCoreModels: vi.fn(async () => ({})),
    coreProviderQuotas: vi.fn(async () => ({
      reports: [{ provider: providerId, quota: { fiveHourPercent: 10 } }],
    })),
    coreCodexQuota: vi.fn(async () => ({})),
  };
  const service = new InferenceProviderService(
    db as never,
    { require: () => ({ subscription: true }) } as never,
    {} as never,
    {} as never,
    { requireClient: async () => client } as never
  );
  vi.spyOn(service, 'getConnection').mockImplementation(async () => row as never);
  const internals = service as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(internals, 'persistModels').mockResolvedValue(undefined);
  const persistQuota = vi.spyOn(internals, 'persistQuota').mockResolvedValue(undefined);
  return { service, client, persistQuota, row: () => row };
}

describe('core connection sync', () => {
  it.each(['anthropic', 'openai'] as const)('parks a %s account the core needs signed in again', async (providerId) => {
    const { service, client, row } = harness(providerId, { parked: true });
    await service.syncConnection('conn-1', true);
    expect(row().status).toBe('reauth_required');
    expect(row().healthReason).toMatch(/Reconnect the account/);
    expect(client.coreProviderLiveModels).not.toHaveBeenCalled();
  });

  it('keeps an ordinary sync failure of a signed-in account stale', async () => {
    const { service, row } = harness('anthropic', { parked: false });
    await service.syncConnection('conn-1', true);
    expect(row().status).toBe('stale');
    expect(row().syncLastError).toBe('Core provider test failed');
  });

  it('does not park an account whose reconnect finished while the sync ran', async () => {
    const { service, row } = harness('anthropic', { parked: true }, 'pending');
    await service.syncConnection('conn-1', true);
    expect(row().status).not.toBe('reauth_required');
  });

  it('returns a parked account to routing once the core lists it as signed in', async () => {
    const { service, row } = harness('anthropic', { parked: false, discovery: true }, 'reauth_required');
    await service.syncConnection('conn-1', true);
    expect(row().status).toBe('healthy');
    expect(row().healthReason).toBeNull();
  });

  it('never gives a ChatGPT account the active account quota when the core has no reading of its own', async () => {
    const { service, persistQuota } = harness('openai', { parked: false, discovery: true });
    await service.syncConnection('conn-1', true);
    expect(persistQuota).toHaveBeenCalledWith('conn-1', []);
  });
});
