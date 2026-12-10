import { describe, expect, it } from 'vitest';
import { HostingProviderError, type HostingRequestOptions } from '../hosting-http.js';
import type { HostingConnection, HostingCreateRequest } from '../hosting-provider.types.js';
import { DigitalOceanHostingAdapter } from './digitalocean.js';
import { HetznerHostingAdapter } from './hetzner.js';

const marker = 'gw-0f9d3c4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGVSPDBP1vX6vQnTq0bKk5bG0r8b8VbWrr1J0cXPq3Fz gw-test';
const request: HostingCreateRequest = {
  name: 'docker-1',
  location: 'fra1',
  size: 's-2vcpu-4gb',
  image: 'debian-13-x64',
  marker,
  userData: '#!/bin/bash\necho install',
  sshPublicKey: publicKey,
};

type Call = { method: string; path: string; body?: unknown };
type Route = (call: Call) => unknown;

/** A provider API that answers from `route` and records every call. */
function fakeHttp(route: Route) {
  const calls: Call[] = [];
  return {
    calls,
    http: {
      async request<T>(path: string, options: HostingRequestOptions = {}): Promise<T> {
        const call = { method: options.method ?? 'GET', path, body: options.body };
        calls.push(call);
        return route(call) as T;
      },
    },
  };
}

const droplet = {
  id: 42,
  name: 'docker-1',
  status: 'new',
  created_at: '2026-12-10T10:00:00Z',
  networks: { v4: [], v6: [] },
  tags: [marker],
};
const server = { id: 7, name: 'docker-1', status: 'initializing', created: '2026-12-10T10:00:00Z', labels: {} };

const providers = [
  {
    name: 'DigitalOcean',
    keysPath: '/v2/account/keys',
    createPath: '/v2/droplets',
    adapter: (http: ReturnType<typeof fakeHttp>['http']) =>
      new DigitalOceanHostingAdapter(
        {
          provider: 'digitalocean',
          baseUrl: 'https://api.digitalocean.com',
          token: 't',
          settings: {},
        } as unknown as HostingConnection,
        http
      ),
    created: { droplet },
    extra: (call: Call) => (call.path === '/v1/oauth/token/info' ? { scopes: ['write'] } : undefined),
  },
  {
    name: 'Hetzner',
    keysPath: '/v1/ssh_keys',
    createPath: '/v1/servers',
    adapter: (http: ReturnType<typeof fakeHttp>['http']) =>
      new HetznerHostingAdapter(
        {
          provider: 'hetzner',
          baseUrl: 'https://api.hetzner.cloud',
          token: 't',
          settings: {},
        } as unknown as HostingConnection,
        http
      ),
    created: { server, action: null },
    extra: () => undefined,
  },
];

describe.each(providers)('$name install key', (provider) => {
  function api(existingKeys: Array<{ id: number; name: string }>, onCreate?: () => unknown) {
    return fakeHttp((call) => {
      const extra = provider.extra(call);
      if (extra) return extra;
      if (call.path === provider.keysPath && call.method === 'GET') return { ssh_keys: existingKeys, meta: {} };
      if (call.path === provider.keysPath && call.method === 'POST') return { ssh_key: { id: 901, name: marker } };
      if (call.path.startsWith(`${provider.keysPath}/`) && call.method === 'DELETE') return {};
      if (call.path === provider.createPath && call.method === 'POST') return onCreate ? onCreate() : provider.created;
      throw new Error(`unexpected ${call.method} ${call.path}`);
    });
  }

  it('registers the operation key under its marker and orders the VM with it', async () => {
    const fake = api([{ id: 5, name: 'someone-else' }]);
    await provider.adapter(fake.http).create(request);
    expect(fake.calls.find((call) => call.method === 'POST' && call.path === provider.keysPath)?.body).toEqual({
      name: marker,
      public_key: publicKey,
    });
    expect(fake.calls.find((call) => call.path === provider.createPath)?.body).toMatchObject({
      ssh_keys: [901],
      user_data: request.userData,
    });
  });

  it('reuses the key of a create whose answer was lost instead of registering a second one', async () => {
    const fake = api([{ id: 77, name: marker }]);
    await provider.adapter(fake.http).create(request);
    expect(fake.calls.some((call) => call.method === 'POST' && call.path === provider.keysPath)).toBe(false);
    expect(fake.calls.find((call) => call.path === provider.createPath)?.body).toMatchObject({ ssh_keys: [77] });
  });

  it('deletes the key again when the provider definitely rejected the VM, and keeps it when the outcome is unknown', async () => {
    const rejected = api([{ id: 77, name: marker }], () => {
      throw new HostingProviderError(422, false, 'rejected');
    });
    await expect(provider.adapter(rejected.http).create(request)).rejects.toThrow('rejected');
    expect(rejected.calls.some((call) => call.method === 'DELETE' && call.path === `${provider.keysPath}/77`)).toBe(
      true
    );
    const unknown = api([{ id: 77, name: marker }], () => {
      throw new HostingProviderError(502, true, 'timeout');
    });
    await expect(provider.adapter(unknown.http).create(request)).rejects.toThrow('timeout');
    expect(unknown.calls.some((call) => call.method === 'DELETE')).toBe(false);
  });

  it('releases exactly the keys named by the marker', async () => {
    const fake = api([
      { id: 77, name: marker },
      { id: 5, name: 'owner-laptop' },
    ]);
    expect(await provider.adapter(fake.http).releaseInstallKey(marker)).toEqual({ deleted: 1 });
    expect(fake.calls.filter((call) => call.method === 'DELETE').map((call) => call.path)).toEqual([
      `${provider.keysPath}/77`,
    ]);
  });
});
