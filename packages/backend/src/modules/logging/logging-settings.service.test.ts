import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@/config/env.js';
import { LEGACY_INSTALL_DIR_NAME, LEGACY_LOGS_DATABASE } from '@/lib/legacy-compat.js';
import {
  checkOutboundDestination,
  evaluateDestinationAddresses,
  OUTBOUND_DESTINATION_BLOCKED_CODE,
  type OutboundDestinationCheck,
} from '@/modules/settings/outbound-destination.js';
import { LoggingSettingsService, loggingDestinationLookup } from './logging-settings.service.js';

const controlPlaneEnv = {
  DATABASE_URL: 'postgres://opfield:secret@postgres:5432/opfield',
  REDIS_URL: 'redis://:secret@redis:6379',
} as Env;

/** Allows any host that is not a control-plane service name, without a DNS lookup. */
async function allowPublic(host: string): Promise<OutboundDestinationCheck> {
  if (['redis', 'postgres', 'app', 'relay', 'registry'].includes(host)) {
    return checkOutboundDestination(host, controlPlaneEnv);
  }
  return { host, resolvedAddresses: ['203.0.113.10'], allowed: true };
}

function serviceWithStored(
  stored: Record<string, unknown> | null,
  checkDestination: (host: string) => Promise<OutboundDestinationCheck> = allowPublic
) {
  let value: Record<string, unknown> | null = stored;
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (value ? [{ value }] : []) }) }) }),
    insert: () => ({
      values: (row: { value: Record<string, unknown> }) => ({
        onConflictDoUpdate: vi.fn(async () => {
          value = row.value;
        }),
      }),
    }),
  };
  const crypto = {
    encryptString: (plain: string) => ({ encryptedKey: plain, encryptedDek: 'dek' }),
    decryptString: (secret: { encryptedKey: string }) => secret.encryptedKey,
  };
  return {
    service: new LoggingSettingsService(db as never, crypto as never, checkDestination),
    stored: () => value,
  };
}

const EXTERNAL = {
  mode: 'external',
  url: 'https://clickhouse.example.com:8443/',
  username: `${LEGACY_INSTALL_DIR_NAME}`,
  password: { encryptedKey: 'stored-password', encryptedDek: 'dek' },
  database: LEGACY_LOGS_DATABASE,
  table: 'logs',
  requestTimeoutMs: 5000,
};

describe('LoggingSettingsService.saveConfig', () => {
  it('does not send the stored ClickHouse password to a new address', async () => {
    const { service, stored } = serviceWithStored(EXTERNAL);

    await expect(
      service.saveConfig({ mode: 'external', url: 'https://clickhouse.attacker.example/' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'CLICKHOUSE_PASSWORD_REQUIRED' });
    expect(stored()).toBe(EXTERNAL);
  });

  it('keeps the stored password for the same ClickHouse and takes a re-entered one for a new address', async () => {
    const { service } = serviceWithStored(EXTERNAL);

    await expect(
      service.saveConfig({ mode: 'external', url: 'https://clickhouse.example.com:8443/', requestTimeoutMs: 9000 })
    ).resolves.toMatchObject({ password: 'stored-password', requestTimeoutMs: 9000 });
    await expect(
      service.saveConfig({ mode: 'external', url: 'https://other.example.com/', password: 'new-password' })
    ).resolves.toMatchObject({ url: 'https://other.example.com/', password: 'new-password' });
  });
});

describe('logging backend destination', () => {
  it('refuses a control-plane service as the ClickHouse endpoint, in either mode', async () => {
    const { service, stored } = serviceWithStored(EXTERNAL);
    for (const mode of ['external', 'local'] as const) {
      await expect(
        service.saveConfig({ mode, url: 'http://redis:6379', username: 'logs', password: 'secret' })
      ).rejects.toMatchObject({ statusCode: 400, code: 'LOGGING_DESTINATION_NOT_ALLOWED' });
    }
    expect(stored()).toBe(EXTERNAL);
  });

  it('refuses a user name or password inside the ClickHouse URL', async () => {
    const { service, stored } = serviceWithStored(EXTERNAL);
    await expect(
      service.saveConfig({ mode: 'external', url: 'https://logs:secret@clickhouse.example.net/', password: 'secret' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'LOGGING_DESTINATION_NOT_ALLOWED' });
    expect(stored()).toBe(EXTERNAL);
  });

  it('keeps an unchanged saved endpoint and the bundled local ClickHouse without a policy lookup', async () => {
    const check = vi.fn(allowPublic);
    const { service } = serviceWithStored(EXTERNAL, check);
    await expect(
      service.saveConfig({ mode: 'external', url: EXTERNAL.url, requestTimeoutMs: 9000 })
    ).resolves.toMatchObject({ url: EXTERNAL.url, requestTimeoutMs: 9000 });
    await expect(service.saveConfig({ mode: 'local' })).resolves.toMatchObject({ mode: 'local' });
    expect(check).not.toHaveBeenCalled();
  });

  it('bounds the ClickHouse request timeout: refused above the limit on save, lowered to it on read', async () => {
    const { service } = serviceWithStored(EXTERNAL);
    await expect(
      service.saveConfig({ mode: 'external', url: EXTERNAL.url, requestTimeoutMs: 10 * 60_000 })
    ).rejects.toMatchObject({ statusCode: 400, code: 'LOGGING_CONFIG_INVALID' });

    const legacy = serviceWithStored({ ...EXTERNAL, requestTimeoutMs: 3_600_000 });
    await expect(legacy.service.getRuntimeConfig()).resolves.toMatchObject({ requestTimeoutMs: 120_000 });
  });

  it('does not show a password an older release kept inside the URL', async () => {
    const { service } = serviceWithStored({ ...EXTERNAL, url: 'https://logs:hunter2@clickhouse.example.com/' });
    const view = await service.getPublicConfig();
    expect(view.url).not.toContain('hunter2');
    expect(view.url).toContain('clickhouse.example.com');
  });

  it('imports a legacy .env endpoint without the destination policy', async () => {
    const check = vi.fn(allowPublic);
    const { service } = serviceWithStored(null, check);
    await expect(
      service.importLegacyEnv({
        CLICKHOUSE_URL: 'http://10.0.0.7:8123',
        CLICKHOUSE_USERNAME: 'logs',
        CLICKHOUSE_PASSWORD: 'secret',
        CLICKHOUSE_DATABASE: 'logs',
        CLICKHOUSE_LOGS_TABLE: 'logs',
        CLICKHOUSE_REQUEST_TIMEOUT_MS: 600_000,
      })
    ).resolves.toBe(true);
    expect(check).not.toHaveBeenCalled();
    await expect(service.getRuntimeConfig()).resolves.toMatchObject({ requestTimeoutMs: 120_000 });
  });
});

/** What a socket would get from the lookup for `host`. */
function lookupAddress(lookup: NonNullable<ReturnType<typeof loggingDestinationLookup>>, host: string) {
  return new Promise<{ error: NodeJS.ErrnoException | null; address: string }>((resolve) => {
    lookup(host, {}, (error, address) => resolve({ error, address: String(address) }));
  });
}

/** The policy decision for `host` when its name answers `address` at connection time. */
function resolvesTo(address: string) {
  return vi.fn(async (host: string) => evaluateDestinationAddresses(host, [address], new Set(), new Set()));
}

describe('logging backend connections', () => {
  it('refuses to connect when the operator address resolves to a refused network at connection time', async () => {
    const lookup = loggingDestinationLookup('https://clickhouse.example.com:8443/', resolvesTo('169.254.169.254'));
    expect(lookup).toBeDefined();

    const result = await lookupAddress(lookup!, 'clickhouse.example.com');

    expect(result.error?.code).toBe(OUTBOUND_DESTINATION_BLOCKED_CODE);
  });

  it('connects an allowed operator address to the address the policy checked', async () => {
    const lookup = loggingDestinationLookup('http://clickhouse.example.com:8123/', resolvesTo('192.0.2.20'));

    const result = await lookupAddress(lookup!, 'clickhouse.example.com');

    expect(result).toEqual({ error: null, address: '192.0.2.20' });
  });

  it('leaves the bundled local ClickHouse to the default resolver', () => {
    const check = resolvesTo('169.254.169.254');
    for (const url of ['http://opfield-clickhouse:8123/', 'http://clickhouse:8123/']) {
      expect(loggingDestinationLookup(url, check)).toBeUndefined();
    }
    expect(check).not.toHaveBeenCalled();
  });
});
