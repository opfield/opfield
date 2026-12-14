import * as acme from 'acme-client';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@/middleware/error-handler.js';
import { ACMEService, type AcmeAccountRecord, type AcmeAccountStore } from './acme.service.js';

describe('ACMEService errors', () => {
  it('answers a failed order with a code and the reason instead of a bare 500', async () => {
    const service = new ACMEService({ directoryUrl: 'http://127.0.0.1:9/directory' });
    service.onHttp01Preflight = async () => {
      throw new Error('no ingress node serves app.internal');
    };
    const error = await service.requestCertHTTP01(['app.internal'], false, 'ops@example.com').catch((e) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ statusCode: 400, code: 'ACME_ISSUANCE_FAILED' });
    expect(error.message).toContain('app.internal');
    expect(error.message).toContain('no ingress node serves app.internal');
  });

  it('keeps the coded errors it raises itself', async () => {
    const error = await new ACMEService().requestCertDNS01Start(['app.example.com']).catch((e) => e);
    expect(error).toMatchObject({ statusCode: 400, code: 'ACME_CONTACT_EMAIL_MISSING' });
  });
});

describe('ACMEService challenge self-check', () => {
  const authz = { identifier: { type: 'dns', value: 'app.example.com' } } as never;

  async function budget(type: 'http-01' | 'dns-01') {
    const seen: unknown[] = [];
    const spy = vi.spyOn(acme.Client.prototype, 'verifyChallenge').mockImplementation(async function (this: any) {
      seen.push(this.backoffOpts);
      return true;
    });
    try {
      await (new ACMEService() as any).selfCheck(Buffer.from('key'), true, authz, { type, token: 't' });
    } finally {
      spy.mockRestore();
    }
    return seen[0];
  }

  it('waits about three minutes for a DNS-01 record, as acme-client did, and 30 s for HTTP-01', async () => {
    expect(await budget('dns-01')).toEqual({ attempts: 10, min: 5000, max: 30000 });
    expect(await budget('http-01')).toEqual({ attempts: 3, min: 2000, max: 4000 });
  });
});

describe('ACMEService account per directory', () => {
  function memoryStore() {
    const accounts = new Map<string, AcmeAccountRecord>();
    const store: AcmeAccountStore = {
      get: async (directoryUrl) => accounts.get(directoryUrl) ?? null,
      create: async (directoryUrl, account) => {
        if (!accounts.has(directoryUrl)) accounts.set(directoryUrl, { ...account });
        return accounts.get(directoryUrl)!;
      },
      setAccountUrl: async (directoryUrl, accountUrl) => {
        accounts.set(directoryUrl, { ...accounts.get(directoryUrl)!, accountUrl });
      },
    };
    return { store, accounts };
  }

  function mockCa() {
    const registrations: string[] = [];
    const orderKeys: string[] = [];
    const spies = [
      vi.spyOn(acme.Client.prototype, 'createAccount').mockImplementation(async function (this: any) {
        registrations.push(String(this.opts.accountKey));
        this.api.accountUrl = 'https://ca.example.test/acct/1';
        return {} as never;
      }),
      vi.spyOn(acme.Client.prototype, 'createOrder').mockImplementation(async function (this: any) {
        orderKeys.push(String(this.opts.accountKey));
        expect(this.getAccountUrl()).toBe('https://ca.example.test/acct/1');
        return { url: `https://ca.example.test/order/${orderKeys.length}` } as never;
      }),
      vi
        .spyOn(acme.Client.prototype, 'getAuthorizations')
        .mockResolvedValue([
          { identifier: { type: 'dns', value: 'app.example.com' }, challenges: [{ type: 'dns-01', token: 't' }] },
        ] as never),
      vi.spyOn(acme.Client.prototype, 'getChallengeKeyAuthorization').mockResolvedValue('key-authorization'),
    ];
    return {
      registrations,
      orderKeys,
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  }

  it('uses one stored account key for every order and registers it once per directory', async () => {
    const { store, accounts } = memoryStore();
    const ca = mockCa();
    try {
      const service = new ACMEService({ directoryUrl: 'https://ca.example.test/directory' });
      service.accountStore = store;
      const first = await service.requestCertDNS01Start(['app.example.com'], false, 'ops@example.com');
      const second = await service.requestCertDNS01Start(['app.example.com'], false, 'other@example.com');

      expect(ca.registrations).toHaveLength(1);
      expect(first.accountKey).toBe(second.accountKey);
      expect(ca.orderKeys).toEqual([first.accountKey, first.accountKey]);
      expect(accounts.get('https://ca.example.test/directory')).toMatchObject({
        accountKeyPem: first.accountKey,
        accountUrl: 'https://ca.example.test/acct/1',
        contactEmail: 'ops@example.com',
      });
    } finally {
      ca.restore();
    }
  });

  it('registers one account when the first orders of a directory run at the same time', async () => {
    const { store } = memoryStore();
    const ca = mockCa();
    try {
      const service = new ACMEService({ directoryUrl: 'https://ca.example.test/directory' });
      service.accountStore = store;
      const results = await Promise.all(
        [1, 2, 3].map(() => service.requestCertDNS01Start(['app.example.com'], false, 'ops@example.com'))
      );
      expect(ca.registrations).toHaveLength(1);
      expect(new Set(results.map((result) => result.accountKey)).size).toBe(1);
    } finally {
      ca.restore();
    }
  });

  it('completes an order on the stored account without registering it again', async () => {
    const { store } = memoryStore();
    const ca = mockCa();
    const verify = vi
      .spyOn(acme.Client.prototype, 'getOrder')
      .mockRejectedValue(new Error('order lookup stopped here'));
    try {
      const service = new ACMEService({ directoryUrl: 'https://ca.example.test/directory' });
      service.accountStore = store;
      const started = await service.requestCertDNS01Start(['app.example.com'], false, 'ops@example.com');
      await expect(
        service.requestCertDNS01Verify(
          started.accountKey,
          started.orderUrl,
          ['app.example.com'],
          false,
          'ops@example.com'
        )
      ).rejects.toMatchObject({ code: 'ACME_ISSUANCE_FAILED' });
      expect(ca.registrations).toHaveLength(1);
    } finally {
      verify.mockRestore();
      ca.restore();
    }
  });
});
