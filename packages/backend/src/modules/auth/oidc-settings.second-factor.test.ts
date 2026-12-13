import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { CryptoService } from '@/services/crypto.service.js';
import {
  OPFIELD_ACCOUNT_CLIENT_KEY,
  OPFIELD_ACCOUNT_MFA_ACR,
  OPFIELD_ACCOUNT_OIDC_SOURCE,
  OidcSettingsService,
  type StoredOidcConfig,
} from './oidc-settings.service.js';

const OIDC_KEY = 'auth:oidc';

/** Settings rows by key, read and written the way OidcSettingsService does. */
function fakeDb(rows = new Map<string, unknown>()) {
  const dialect = new PgDialect();
  const keyOf = (condition: SQL) => dialect.sqlToQuery(condition).params[0] as string;
  return {
    rows,
    select: () => ({
      from: () => ({
        where: (condition: SQL) => ({
          limit: async () => (rows.has(keyOf(condition)) ? [{ value: rows.get(keyOf(condition)) }] : []),
        }),
      }),
    }),
    insert: () => ({
      values: (row: { key: string; value: unknown }) => ({
        onConflictDoUpdate: async () => {
          rows.set(row.key, row.value);
        },
      }),
    }),
  };
}

function service(rows?: Map<string, unknown>) {
  const crypto = new CryptoService('11'.repeat(32));
  const db = fakeDb(rows);
  return { db, crypto, oidc: new OidcSettingsService(db as never, crypto) };
}

const provider = {
  issuer: 'https://id.customer.example/',
  clientId: 'opfield',
  clientSecret: 'secret',
  redirectUri: 'https://opfield.example.com/auth/callback',
};

describe('OIDC provider second-factor rule', () => {
  it('trusts nothing without proof on a new provider and keeps the values it is given', async () => {
    const { oidc } = service();

    const saved = await oidc.saveConfig({ ...provider, secondFactorAmrValues: [' mfa ', 'mfa', 'hwk'] });

    expect(saved).toMatchObject({
      trustProviderSecondFactor: false,
      secondFactorAcrValues: [],
      secondFactorAmrValues: ['mfa', 'hwk'],
    });
    expect((await oidc.getRuntimeConfig())?.secondFactor).toEqual({
      acrValues: [],
      amrValues: ['mfa', 'hwk'],
      trustProvider: false,
    });
  });

  it('keeps trusting a provider saved by an earlier release, also after an edit that omits the choice', async () => {
    const { oidc, db, crypto } = service();
    const legacy: StoredOidcConfig = {
      issuer: provider.issuer,
      clientId: provider.clientId,
      clientSecret: crypto.encryptString('secret'),
      redirectUri: provider.redirectUri,
      scopes: 'openid email profile',
    };
    db.rows.set(OIDC_KEY, legacy);

    expect((await oidc.getRuntimeConfig())?.secondFactor.trustProvider).toBe(true);
    await oidc.saveConfig({ ...provider, displayName: 'Corp SSO' });
    expect((db.rows.get(OIDC_KEY) as StoredOidcConfig).trustProviderSecondFactor).toBe(true);

    await oidc.saveConfig({ ...provider, trustProviderSecondFactor: false, secondFactorAcrValues: ['phr'] });
    expect((await oidc.getRuntimeConfig())?.secondFactor).toEqual({
      acrValues: ['phr'],
      amrValues: [],
      trustProvider: false,
    });
  });

  it('trusts a provider imported from the legacy environment on an upgrade', async () => {
    const { oidc } = service();

    await oidc.importLegacyEnv({
      OIDC_ISSUER: provider.issuer,
      OIDC_CLIENT_ID: provider.clientId,
      OIDC_CLIENT_SECRET: provider.clientSecret,
      OIDC_REDIRECT_URI: provider.redirectUri,
      OIDC_SCOPES: 'openid email profile',
    });

    expect((await oidc.getRuntimeConfig())?.secondFactor.trustProvider).toBe(true);
  });

  it('proves the Opfield account second factor only by its mfa acr and never trusts it without', async () => {
    const { oidc, db } = service();
    await oidc.saveOpfieldAccountProvider({ ...provider, issuer: 'https://account.opfield.dev' });
    // Even a stored trust choice is ignored for the Opfield account.
    db.rows.set(OIDC_KEY, { ...(db.rows.get(OIDC_KEY) as StoredOidcConfig), trustProviderSecondFactor: true });

    expect((await oidc.getRuntimeConfig())?.secondFactor).toEqual({
      acrValues: [OPFIELD_ACCOUNT_MFA_ACR],
      amrValues: [],
      trustProvider: false,
    });
    expect((db.rows.get(OIDC_KEY) as StoredOidcConfig).source).toBe(OPFIELD_ACCOUNT_OIDC_SOURCE);
  });

  it('refuses values with spaces or too many of them', async () => {
    const { oidc } = service();

    await expect(oidc.saveConfig({ ...provider, secondFactorAcrValues: ['two words'] })).rejects.toMatchObject({
      code: 'OIDC_CONFIG_INVALID',
    });
    await expect(
      oidc.saveConfig({ ...provider, secondFactorAmrValues: Array.from({ length: 11 }, (_, i) => `v${i}`) })
    ).rejects.toMatchObject({ code: 'OIDC_CONFIG_INVALID' });
  });
});

describe('Opfield account issuers (sso-revoke)', () => {
  it('names the kept cloud client and an Opfield account provider, never a customer provider', async () => {
    const { oidc, db } = service();
    expect(await oidc.getOpfieldAccountIssuers()).toEqual([]);

    await oidc.saveConfig(provider);
    expect(await oidc.getOpfieldAccountIssuers()).toEqual([]);

    await oidc.saveOpfieldAccountProvider({ ...provider, issuer: 'https://account.opfield.dev' });
    expect(await oidc.getOpfieldAccountIssuers()).toEqual(['https://account.opfield.dev/']);

    // The admin replaces the provider with their own SSO: the kept cloud client still names the portal.
    await oidc.saveConfig(provider);
    expect(db.rows.has(OPFIELD_ACCOUNT_CLIENT_KEY)).toBe(true);
    expect(await oidc.getOpfieldAccountIssuers()).toEqual(['https://account.opfield.dev/']);
  });
});
