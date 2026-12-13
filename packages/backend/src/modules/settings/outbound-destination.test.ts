import type { LookupAddress } from 'node:dns';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '@/config/env.js';
import {
  checkOutboundDestination,
  controlPlaneAddresses,
  controlPlaneHostnames,
  evaluateDestinationAddresses,
  OUTBOUND_DESTINATION_BLOCKED_CODE,
  type OutboundDestinationCheck,
  outboundPolicyLookup,
  resetControlPlaneAddressCache,
} from './outbound-destination.js';

const env = {
  DATABASE_URL: 'postgres://opfield:secret@postgres:5432/opfield',
  REDIS_URL: 'redis://:secret@redis:6379',
  OPFIELD_RELAY_TARGET: 'relay:9443',
  OPFIELD_RELAY_SERVICE_NAME: 'relay',
} as Env;
const denyPrivate = { allowPrivateNetworks: false, allowedPrivateCidrs: [] };
const none = new Set<string>();

beforeEach(async () => {
  resetControlPlaneAddressCache();
  // The control-plane names resolve to nothing here; the cache keeps that answer for the checks below.
  await controlPlaneAddresses(env, async () => []);
});

afterEach(() => {
  resetControlPlaneAddressCache();
});

describe('outbound destinations of user connections', () => {
  it('refuses the control-plane services and the hosts of the database and Redis URLs by name', async () => {
    const external = {
      ...env,
      DATABASE_URL: 'postgres://opfield:secret@db.internal:5432/opfield',
      REDIS_URL: 'redis://cache.internal:6379',
    } as Env;
    for (const host of ['redis', 'postgres', 'app', 'relay', 'registry', 'REDIS.', 'db.internal', 'cache.internal']) {
      const check = await checkOutboundDestination(
        host,
        { allowPrivateNetworks: true, allowedPrivateCidrs: ['0.0.0.0/0'] },
        external
      );
      expect(check, host).toMatchObject({ allowed: false });
    }
  });

  it('refuses loopback, link-local and metadata addresses whatever the allowlist says', async () => {
    const everything = { allowPrivateNetworks: true, allowedPrivateCidrs: ['0.0.0.0/0', '::/0'] };
    for (const host of ['127.0.0.1', '127.8.9.10', '::1', '[::1]', '169.254.169.254', '169.254.10.1', 'fe80::1']) {
      await expect(checkOutboundDestination(host, everything, env), host).resolves.toMatchObject({ allowed: false });
    }
  });

  it('refuses a private address unless the operator allowlisted its range', () => {
    expect(evaluateDestinationAddresses('db', ['10.20.0.15'], denyPrivate, none, none).allowed).toBe(false);
    expect(
      evaluateDestinationAddresses(
        'db',
        ['10.20.0.15'],
        { allowPrivateNetworks: true, allowedPrivateCidrs: ['10.20.0.0/16'] },
        none,
        none
      ).allowed
    ).toBe(true);
    expect(
      evaluateDestinationAddresses(
        'db',
        ['192.168.1.5'],
        { allowPrivateNetworks: true, allowedPrivateCidrs: ['10.20.0.0/16'] },
        none,
        none
      ).allowed
    ).toBe(false);
  });

  it('refuses addresses of the control plane and of Opfield itself even when allowlisted', () => {
    const allowAll = { allowPrivateNetworks: true, allowedPrivateCidrs: ['10.0.0.0/8'] };
    expect(evaluateDestinationAddresses('db', ['10.0.0.5'], allowAll, new Set(['10.0.0.5']), none).allowed).toBe(false);
    expect(evaluateDestinationAddresses('db', ['10.0.0.6'], allowAll, none, new Set(['10.0.0.6'])).allowed).toBe(false);
  });

  it('refuses a name when any of its addresses is refused', () => {
    expect(evaluateDestinationAddresses('db', ['203.0.113.5', '127.0.0.1'], denyPrivate, none, none).allowed).toBe(
      false
    );
    expect(evaluateDestinationAddresses('db', ['203.0.113.5'], denyPrivate, none, none).allowed).toBe(true);
  });

  it('lists the control-plane names from the environment', () => {
    expect([...controlPlaneHostnames(env)]).toEqual(
      expect.arrayContaining(['app', 'relay', 'registry', 'postgres', 'redis'])
    );
  });
});

describe('outbound policy lookup', () => {
  function lookupWith(result: OutboundDestinationCheck) {
    return outboundPolicyLookup(async () => result);
  }

  function run(
    lookup: ReturnType<typeof outboundPolicyLookup>,
    options: object
  ): Promise<{ error: NodeJS.ErrnoException | null; address: string | LookupAddress[]; family?: number }> {
    return new Promise((resolve) => {
      lookup(
        'db.example',
        options as never,
        ((error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) =>
          resolve({ error, address, family })) as never
      );
    });
  }

  it('connects only to the addresses the policy checked', async () => {
    const lookup = lookupWith({ host: 'db.example', resolvedAddresses: ['203.0.113.5', '2001:db8::5'], allowed: true });

    await expect(run(lookup, {})).resolves.toMatchObject({ error: null, address: '203.0.113.5', family: 4 });
    await expect(run(lookup, { family: 6 })).resolves.toMatchObject({ error: null, address: '2001:db8::5', family: 6 });
    await expect(run(lookup, { all: true })).resolves.toMatchObject({
      error: null,
      address: [
        { address: '203.0.113.5', family: 4 },
        { address: '2001:db8::5', family: 6 },
      ],
    });
  });

  it('fails the connection with the policy error code when the destination is refused', async () => {
    const lookup = lookupWith({
      host: 'db.example',
      resolvedAddresses: ['127.0.0.1'],
      allowed: false,
      reason: 'loopback',
    });

    const result = await run(lookup, {});

    expect(result.error?.code).toBe(OUTBOUND_DESTINATION_BLOCKED_CODE);
  });
});
