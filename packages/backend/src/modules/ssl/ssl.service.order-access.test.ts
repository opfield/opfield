import { getTableName } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { domains, proxyHosts, sslCertificates } from '@/db/schema/index.js';
import { AppError } from '@/middleware/error-handler.js';
import type { RequestACMECertInput } from './ssl.schemas.js';
import { ACME_NAME_ORDER_LIMIT, MANUAL_ACME_RENEWAL_INTERVAL_MS, SSLService } from './ssl.service.js';

interface FakeState {
  cert?: Record<string, unknown>;
  rows?: Record<string, unknown[]>;
  /** Whether the manual renewal slot update matches the certificate row. */
  renewalSlotFree?: boolean;
}

function fakeDb(state: FakeState) {
  const select = () => {
    let table = '';
    const chain: any = {
      from(source: any) {
        table = getTableName(source);
        return chain;
      },
      where: () => chain,
      limit: () => chain,
      innerJoin: () => chain,
      orderBy: () => chain,
      // biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's awaitable query builder
      then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
        Promise.resolve(state.rows?.[table] ?? []).then(resolve, reject),
    };
    return chain;
  };
  const update = (table: any) => ({
    set: () => ({
      where: () => {
        const done: any = Promise.resolve(undefined);
        done.returning = async () =>
          getTableName(table) === getTableName(sslCertificates) && state.renewalSlotFree ? [{ id: 'cert-1' }] : [];
        return done;
      },
    }),
  });
  return {
    select,
    update,
    query: { sslCertificates: { findFirst: vi.fn(async () => state.cert ?? null) } },
  };
}

function serviceWith(state: FakeState) {
  const acme = {
    requestCertHTTP01: vi.fn(async () => {
      throw new AppError(400, 'ACME_ISSUANCE_FAILED', 'stopped by the test');
    }),
    requestCertDNS01Start: vi.fn(async () => {
      throw new AppError(400, 'ACME_ISSUANCE_FAILED', 'stopped by the test');
    }),
  };
  const service = new SSLService(fakeDb(state) as never, acme as never, {} as never, {} as never, {} as never);
  return { service, acme };
}

function order(overrides: Partial<RequestACMECertInput> = {}): RequestACMECertInput {
  return {
    domains: ['app.example.com'],
    challengeType: 'http-01',
    provider: 'letsencrypt',
    autoRenew: true,
    folderId: null,
    ...overrides,
  } as RequestACMECertInput;
}

const ISSUER = ['ssl:cert:issue'];

describe('SSLService certificate orders', () => {
  it('refuses a name covered by a registered domain the caller cannot see, before any ACME call', async () => {
    const { service, acme } = serviceWith({
      rows: { [getTableName(domains)]: [{ id: 'domain-1', domain: '*.example.com', folderId: null }] },
    });
    await expect(
      service.requestACMECert(order(), 'user-1', 'ops@example.com', { scopes: ISSUER })
    ).rejects.toMatchObject({ statusCode: 403, details: { requiredScope: 'domains:view:domain-1' } });
    expect(acme.requestCertHTTP01).not.toHaveBeenCalled();
  });

  it('refuses a name another team serves through a route', async () => {
    const { service, acme } = serviceWith({
      rows: { [getTableName(proxyHosts)]: [{ id: 'route-1', domainNames: ['app.example.com'] }] },
    });
    await expect(
      service.requestACMECert(order(), 'user-1', 'ops@example.com', { scopes: ISSUER })
    ).rejects.toMatchObject({ statusCode: 403, details: { requiredScope: 'proxy:edit:route-1' } });
    expect(acme.requestCertHTTP01).not.toHaveBeenCalled();
  });

  it('refuses a new order for a name that had the maximum number of orders within the window', async () => {
    const { service, acme } = serviceWith({});
    for (let attempt = 0; attempt < ACME_NAME_ORDER_LIMIT; attempt += 1) {
      await expect(
        service.requestACMECert(order(), 'user-1', 'ops@example.com', { scopes: ISSUER })
      ).rejects.toMatchObject({ code: 'ACME_ISSUANCE_FAILED' });
    }
    await expect(
      service.requestACMECert(
        order({ domains: ['APP.example.com', 'other.example.com'] }),
        'user-2',
        'ops@example.com',
        {
          scopes: ISSUER,
        }
      )
    ).rejects.toMatchObject({ statusCode: 429, code: 'ACME_NAME_ORDER_LIMIT', details: { name: 'app.example.com' } });
    expect(acme.requestCertHTTP01).toHaveBeenCalledTimes(ACME_NAME_ORDER_LIMIT);
    // Another name is not limited by it.
    await expect(
      service.requestACMECert(order({ domains: ['other.example.com'] }), 'user-1', 'ops@example.com', {
        scopes: ISSUER,
      })
    ).rejects.toMatchObject({ code: 'ACME_ISSUANCE_FAILED' });
  });
});

describe('SSLService manual renewal', () => {
  const recent = new Date(Date.now() - MANUAL_ACME_RENEWAL_INTERVAL_MS / 3);
  const cert = (status: string) => ({
    id: 'cert-1',
    name: 'app.example.com',
    type: 'acme',
    status,
    domainNames: ['app.example.com'],
    acmeChallengeType: 'http-01',
    acmeProvider: 'letsencrypt',
    acmeAccountKey: JSON.stringify({ contactEmail: 'ops@example.com' }),
    lastRenewalAttemptAt: recent,
    notAfter: new Date(Date.now() + 10 * 86_400_000),
  });

  it('refuses a second manual renewal within the interval, also after a failed one', async () => {
    for (const status of ['active', 'error']) {
      const { service, acme } = serviceWith({
        cert: cert(status),
        renewalSlotFree: false,
        rows: { [getTableName(sslCertificates)]: [{ lastRenewalAttemptAt: recent }] },
      });
      const error = await service
        .renewCert('cert-1', 'user-1', 'ops@example.com', { actorScopes: ['ssl:cert:renew'], manual: true })
        .catch((caught) => caught);
      expect(error).toMatchObject({ statusCode: 429, code: 'SSL_RENEWAL_TOO_SOON' });
      expect(Date.parse(error.details.retryAfter)).toBe(recent.getTime() + MANUAL_ACME_RENEWAL_INTERVAL_MS);
      expect(acme.requestCertHTTP01).not.toHaveBeenCalled();
    }
  });

  it('renews by hand once the interval passed, and never limits the automatic renewal', async () => {
    const manual = serviceWith({ cert: cert('active'), renewalSlotFree: true });
    await expect(
      manual.service.renewCert('cert-1', 'user-1', 'ops@example.com', { manual: true })
    ).rejects.toMatchObject({ code: 'ACME_ISSUANCE_FAILED' });
    expect(manual.acme.requestCertHTTP01).toHaveBeenCalledTimes(1);

    const automatic = serviceWith({ cert: cert('active'), renewalSlotFree: false });
    await expect(automatic.service.renewCert('cert-1', 'system')).rejects.toMatchObject({
      code: 'ACME_ISSUANCE_FAILED',
    });
    expect(automatic.acme.requestCertHTTP01).toHaveBeenCalledTimes(1);
  });
});
