import type { LookupAddress } from 'node:dns';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '@/config/env.js';
import {
  checkOutboundDestination,
  checkOutboundDestinationUrl,
  controlPlaneAddresses,
  controlPlaneHostnames,
  evaluateDestinationAddresses,
  OUTBOUND_DESTINATION_BLOCKED_CODE,
  type OutboundDestinationCheck,
  outboundPolicyLookup,
  ownInterfaceSubnets,
  resetControlPlaneAddressCache,
} from './outbound-destination.js';

const env = {
  DATABASE_URL: 'postgres://opfield:secret@postgres:5432/opfield',
  REDIS_URL: 'redis://:secret@redis:6379',
  OPFIELD_RELAY_TARGET: 'relay:9443',
  OPFIELD_RELAY_SERVICE_NAME: 'relay',
} as Env;
const none = new Set<string>();
const composeBridge = () => ({
  eth0: [
    {
      address: '172.18.0.4',
      netmask: '255.255.0.0',
      family: 'IPv4' as const,
      mac: '02:42:ac:12:00:04',
      internal: false,
      cidr: '172.18.0.4/16',
    },
  ],
  lo: [
    {
      address: '127.0.0.1',
      netmask: '255.0.0.0',
      family: 'IPv4' as const,
      mac: '00:00:00:00:00:00',
      internal: true,
      cidr: '127.0.0.1/8',
    },
  ],
});

beforeEach(async () => {
  resetControlPlaneAddressCache();
  // The control-plane names resolve to nothing here and the container sits on one Compose bridge; the caches keep
  // those answers for the checks below.
  await controlPlaneAddresses(env, async () => []);
  ownInterfaceSubnets(composeBridge);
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
      await expect(checkOutboundDestination(host, external), host).resolves.toMatchObject({ allowed: false });
    }
  });

  it('refuses loopback, link-local and metadata addresses', async () => {
    for (const host of [
      '127.0.0.1',
      '127.8.9.10',
      '::1',
      '[::1]',
      '169.254.169.254',
      '169.254.10.1',
      'fe80::1',
      'fd00:ec2::254',
      '100.100.100.200',
    ]) {
      await expect(checkOutboundDestination(host, env), host).resolves.toMatchObject({ allowed: false });
    }
  });

  it('allows private networks without an allowlist', async () => {
    for (const host of ['192.168.1.5', '10.20.0.15', '172.19.0.5', 'fd12:3456::7']) {
      await expect(checkOutboundDestination(host, env), host).resolves.toMatchObject({
        allowed: true,
        resolvedAddresses: [host],
      });
    }
  });

  it("refuses the subnets of the container's own interfaces, gateway included", async () => {
    for (const host of ['172.18.0.1', '172.18.0.9', '172.18.255.254']) {
      await expect(checkOutboundDestination(host, env), host).resolves.toMatchObject({ allowed: false });
    }
    expect(evaluateDestinationAddresses('db', ['172.18.0.1'], none, none, ['172.18.0.4/16']).allowed).toBe(false);
  });

  it('reads the subnets of non-loopback interfaces only', () => {
    resetControlPlaneAddressCache();
    expect(ownInterfaceSubnets(composeBridge)).toEqual(['172.18.0.4/16']);
  });

  it('refuses addresses of the control plane and of Opfield itself', () => {
    expect(evaluateDestinationAddresses('db', ['10.0.0.5'], new Set(['10.0.0.5']), none).allowed).toBe(false);
    expect(evaluateDestinationAddresses('db', ['10.0.0.6'], none, new Set(['10.0.0.6'])).allowed).toBe(false);
  });

  it('refuses a name when any of its addresses is refused', () => {
    expect(evaluateDestinationAddresses('db', ['203.0.113.5', '127.0.0.1'], none, none).allowed).toBe(false);
    expect(evaluateDestinationAddresses('db', ['203.0.113.5'], none, none).allowed).toBe(true);
  });

  it('lists the control-plane names from the environment', () => {
    expect([...controlPlaneHostnames(env)]).toEqual(
      expect.arrayContaining(['app', 'relay', 'registry', 'postgres', 'redis'])
    );
  });
});

describe('outbound destination URLs', () => {
  const check = (host: string) => checkOutboundDestination(host, env);

  it('refuses a control-plane service, loopback and metadata behind a URL', async () => {
    for (const url of ['http://redis:6379', 'https://postgres/', 'http://127.0.0.1:8123', 'http://169.254.169.254/']) {
      await expect(checkOutboundDestinationUrl(url, check), url).resolves.toMatchObject({ allowed: false });
    }
  });

  it('refuses a user name or password in the URL and schemes other than http and https', async () => {
    let calls = 0;
    const counted = async (host: string) => {
      calls += 1;
      return check(host);
    };
    for (const url of [
      'https://user:secret@logs.example.com/',
      'https://user@logs.example.com/',
      'ftp://10.20.0.15/',
    ]) {
      await expect(checkOutboundDestinationUrl(url, counted), url).resolves.toMatchObject({ allowed: false });
    }
    await expect(checkOutboundDestinationUrl('not a url', counted)).resolves.toMatchObject({ allowed: false });
    // Refused before any name lookup.
    expect(calls).toBe(0);
  });

  it('allows a private-network address like a database connection', async () => {
    await expect(checkOutboundDestinationUrl('https://10.20.0.15:8443/', check)).resolves.toMatchObject({
      allowed: true,
      resolvedAddresses: ['10.20.0.15'],
    });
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
