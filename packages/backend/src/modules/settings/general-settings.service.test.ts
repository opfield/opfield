import { describe, expect, it, vi } from 'vitest';
import type { EventBusService } from '@/services/event-bus.service.js';
import { type GeneralSettings, GeneralSettingsService } from './general-settings.service.js';

describe('GeneralSettingsService change events', () => {
  function changed(current: Partial<GeneralSettings>, next: Partial<GeneralSettings>) {
    const publish = vi.fn();
    const service = new GeneralSettingsService({} as never, undefined, { publish } as unknown as EventBusService);
    const base = { relay: {}, features: {}, hideExternalBranding: false, relayPolicyLeaseHours: 72 };
    return (service as unknown as { afterConfigChanged(a: unknown, b: unknown): Promise<void> })
      .afterConfigChanged({ ...base, ...current }, { ...base, ...next })
      .then(() => publish.mock.calls[0]?.[1] as { relayChanged: boolean });
  }

  it('publishes a changed relay policy lease to the relays at once', async () => {
    expect(await changed({ relayPolicyLeaseHours: 72 }, { relayPolicyLeaseHours: 1 })).toMatchObject({
      relayChanged: true,
    });
    expect(await changed({}, {})).toMatchObject({ relayChanged: false });
  });
});

describe('GeneralSettingsService feature switches and the license plan', () => {
  /** A settings row in the database, written back by every save. */
  function withStored(features: Partial<GeneralSettings['features']> | null, entitled: readonly string[]) {
    let stored: Record<string, unknown> | undefined = features ? { features } : undefined;
    const rows = () => ({
      from: () => ({ where: () => ({ limit: async () => (stored ? [{ value: stored }] : []) }) }),
    });
    const tx = {
      execute: vi.fn(async () => undefined),
      select: vi.fn(rows),
      insert: vi.fn(() => ({
        values: (row: { value: Record<string, unknown> }) => ({
          onConflictDoUpdate: async () => {
            stored = row.value;
          },
        }),
      })),
    };
    const db = {
      select: vi.fn(rows),
      transaction: vi.fn(async (write: (executor: typeof tx) => unknown) => write(tx)),
    };
    const service = new GeneralSettingsService(db as never, undefined, {
      publish: vi.fn(),
    } as unknown as EventBusService);
    const requireFeature = vi.fn(async (feature: string) => {
      if (entitled.includes(feature)) return;
      throw Object.assign(new Error('A higher license plan is required'), {
        code: 'LICENSE_ENTITLEMENT_REQUIRED',
        details: { feature },
      });
    });
    service.setLicensePolicyService({ requireFeature } as never);
    return {
      service,
      requireFeature,
      stored: () => stored as { updateChannel?: string; features: Record<string, unknown> },
    };
  }

  /** What the general settings card sends: every stored setting, the changed ones replaced. */
  async function cardBody(service: GeneralSettingsService, changes: Partial<GeneralSettings>) {
    const current = await service.getConfig();
    return { ...current, ...changes, features: { ...current.features, ...changes.features } };
  }

  it('saves the card of a Community installation with the default switches', async () => {
    const { service, requireFeature, stored } = withStored(null, []);

    const saved = await service.updateConfig(await cardBody(service, { updateChannel: 'preview' }));

    expect(saved.updateChannel).toBe('preview');
    expect(stored().updateChannel).toBe('preview');
    expect(saved.features).toMatchObject({ pkiEnabled: true, siemEnabled: true });
    expect(requireFeature).not.toHaveBeenCalled();
  });

  it('does not let Community turn on PKI or SIEM that are off', async () => {
    for (const [flag, feature] of [
      ['pkiEnabled', 'internal-pki'],
      ['siemEnabled', 'siem-export'],
    ] as const) {
      const { service, requireFeature, stored } = withStored({ pkiEnabled: false, siemEnabled: false }, []);
      const body = await cardBody(service, { updateChannel: 'preview', features: { [flag]: true } as never });

      await expect(service.updateConfig(body)).rejects.toMatchObject({
        code: 'LICENSE_ENTITLEMENT_REQUIRED',
        details: { feature },
      });
      expect(requireFeature).toHaveBeenCalledWith(feature);
      expect(stored().features[flag]).toBe(false);
      expect(stored().updateChannel).toBeUndefined();
    }
  });

  it('lets Community turn PKI and SIEM off', async () => {
    const { service, requireFeature, stored } = withStored(null, []);

    await service.updateConfig({ features: { pkiEnabled: false, siemEnabled: false } });

    expect(stored().features).toMatchObject({ pkiEnabled: false, siemEnabled: false });
    expect(requireFeature).not.toHaveBeenCalled();
  });

  it('checks the switches against the stored settings, not the cached ones', async () => {
    const { service, requireFeature, stored } = withStored({ pkiEnabled: false }, []);
    // Cached while PKI was on; another process has turned it off since.
    const cached = await service.getConfig();
    Object.assign(service, { cached: { ...cached, features: { ...cached.features, pkiEnabled: true } } });

    await expect(service.updateConfig({ features: { pkiEnabled: true } })).rejects.toMatchObject({
      code: 'LICENSE_ENTITLEMENT_REQUIRED',
    });
    expect(requireFeature).toHaveBeenCalledWith('internal-pki');
    expect(stored().features.pkiEnabled).toBe(false);
  });

  it('lets Enterprise turn PKI and SIEM on and save the card as before', async () => {
    const { service, requireFeature, stored } = withStored({ pkiEnabled: false, siemEnabled: false }, [
      'internal-pki',
      'siem-export',
    ]);

    await service.updateConfig(
      await cardBody(service, { updateChannel: 'preview', features: { pkiEnabled: true, siemEnabled: true } as never })
    );

    expect(requireFeature).toHaveBeenCalledWith('internal-pki');
    expect(requireFeature).toHaveBeenCalledWith('siem-export');
    expect(stored()).toMatchObject({ updateChannel: 'preview', features: { pkiEnabled: true, siemEnabled: true } });
    await service.updateConfig(await cardBody(service, { updateChannel: 'stable' }));
    expect(stored()).toMatchObject({ updateChannel: 'stable', features: { pkiEnabled: true, siemEnabled: true } });
  });
});
