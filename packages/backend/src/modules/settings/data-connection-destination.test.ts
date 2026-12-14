import { describe, expect, it, vi } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { databaseCommercialRuntime } from '@/modules/databases/database-commercial-runtime.js';
import { storageCommercialRuntime } from '@/modules/object-storage/storage-commercial-runtime.js';
import { checkDataConnectionDestination, dataConnectionPolicyLookup } from './data-connection-destination.js';
import type { OutboundDestinationCheck } from './outbound-destination.js';
import { OutboundWebhookPolicyService } from './outbound-webhook-policy.service.js';

function resolvingTo(...addresses: string[]) {
  return vi.fn(
    async (host: string): Promise<OutboundDestinationCheck> => ({ host, resolvedAddresses: addresses, allowed: true })
  );
}

const strict = async () => true;
const lenient = async () => false;

describe('checkDataConnectionDestination', () => {
  it('allows a private network address while private networks are allowed for data connections', async () => {
    const result = await checkDataConnectionDestination('db.lan', resolvingTo('192.168.10.4'), lenient);

    expect(result).toEqual({ host: 'db.lan', resolvedAddresses: ['192.168.10.4'], allowed: true });
  });

  it.each([
    '10.1.2.3',
    '172.16.5.4',
    '192.168.10.4',
    '100.64.0.9',
    'fd12:3456::1',
  ])('refuses the private address %s when the outbound policy refuses private networks for data connections', async (address) => {
    const result = await checkDataConnectionDestination('db.lan', resolvingTo(address), strict);

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain(`Address ${address} is on a private network`);
  });

  it('refuses a name with any private address among public ones', async () => {
    const result = await checkDataConnectionDestination(
      'db.example.com',
      resolvingTo('203.0.113.10', '10.0.0.5'),
      strict
    );

    expect(result.allowed).toBe(false);
    expect(result.resolvedAddresses).toEqual(['203.0.113.10', '10.0.0.5']);
  });

  it('allows a public address when private networks are refused', async () => {
    const result = await checkDataConnectionDestination('db.example.com', resolvingTo('203.0.113.10'), strict);

    expect(result.allowed).toBe(true);
  });

  it('keeps what the outbound destination policy refuses, without reading the setting', async () => {
    const refusePrivate = vi.fn(lenient);
    const refused: OutboundDestinationCheck = {
      host: 'redis',
      resolvedAddresses: [],
      allowed: false,
      reason: 'redis is an Opfield control-plane service',
    };

    const result = await checkDataConnectionDestination('redis', async () => refused, refusePrivate);

    expect(result).toBe(refused);
    expect(refusePrivate).not.toHaveBeenCalled();
  });

  it('gives sockets only the addresses the data-connection policy allowed', async () => {
    const lookup = dataConnectionPolicyLookup((host) =>
      checkDataConnectionDestination(host, resolvingTo('10.0.0.5'), strict)
    );

    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
      lookup('db.lan', {}, (lookupError) => resolve(lookupError))
    );

    expect(error?.code).toBe('EOUTBOUNDPOLICY');
  });
});

describe('the outbound policy setting for data connections', () => {
  function serviceWith(stored: unknown) {
    const db = {
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => (stored === undefined ? [] : [{ value: stored }]) }) }),
      }),
    } as unknown as DrizzleClient;
    return new OutboundWebhookPolicyService(db);
  }

  it('is off on an installation that never set it, so private networks stay reachable', async () => {
    expect((await serviceWith(undefined).getConfig()).blockPrivateDataConnections).toBe(false);
    expect(
      (await serviceWith({ allowPrivateNetworks: false, allowedPrivateCidrs: [] }).getConfig())
        .blockPrivateDataConnections
    ).toBe(false);
  });

  it('reads the stored choice', async () => {
    expect((await serviceWith({ blockPrivateDataConnections: true }).getConfig()).blockPrivateDataConnections).toBe(
      true
    );
  });
});

describe('the destination policy given to database and storage connections', () => {
  it('is the data-connection policy, so the outbound policy setting applies to them', () => {
    expect(databaseCommercialRuntime.checkConfiguredOutboundDestination).toBe(checkDataConnectionDestination);
    expect(databaseCommercialRuntime.outboundPolicyLookup).toBe(dataConnectionPolicyLookup);
    expect(storageCommercialRuntime.checkConfiguredOutboundDestination).toBe(checkDataConnectionDestination);
    expect(storageCommercialRuntime.outboundPolicyLookup).toBe(dataConnectionPolicyLookup);
  });
});
