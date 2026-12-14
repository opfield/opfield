// The schema barrel first: loading the proxy service alone enters the schema import cycle mid-way.
import '@/db/schema/index.js';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@/middleware/error-handler.js';
import { NginxCertificateDistributionService } from '@/services/nginx-certificate-distribution.service.js';
import { isNodeNotConnectedError } from '@/services/node-connection-errors.js';
import { ProxyService } from './proxy.service.js';

const NODE_ID = 'c0000000-0000-4000-8000-000000000001';
const V2 = 'nginx_certificate_distribution_v2';
const configGenerator = {
  getVersionedCertPaths: (id: string) => ({ certPath: `/v2/${id}/cert`, keyPath: `/v2/${id}/key`, chainPath: null }),
};

function tlsRoute(index: number) {
  return {
    id: `22222222-2222-4222-8222-00000000000${index}`,
    type: 'proxy',
    domainNames: [`r${index}.example.com`],
    enabled: true,
    nodeId: NODE_ID,
    ingressGroupId: null,
    upstreamKind: 'manual',
    sslEnabled: true,
    sslCertificateId: `33333333-3333-4333-8333-00000000000${index}`,
    internalCertificateId: null,
  } as any;
}

/**
 * The reconnect of an Nginx node whose daemon reported TLS distribution v2, over fakes: the node row, the control
 * session, the certificate assets and the replica rows the distribution service writes.
 */
function harness(options: { status: 'online' | 'offline'; capabilities: string[] }) {
  const node = {
    id: NODE_ID,
    type: 'nginx',
    status: options.status,
    capabilities: { capabilities: options.capabilities },
  };
  const session = { connected: true };
  const replicaWrites: Array<Record<string, unknown>> = [];
  const listed = [tlsRoute(1), tlsRoute(2), tlsRoute(3)];
  // The resync re-reads each listed route under its lock, in list order.
  const rereads = [...listed];
  const db = {
    query: {
      proxyHosts: {
        findMany: vi.fn(async () => listed),
        findFirst: vi.fn(async () => rereads.shift()),
      },
      nodes: { findFirst: vi.fn(async () => ({ ...node })) },
      nginxCertificateAssets: {
        findFirst: vi.fn(async () => ({
          id: 'asset-1',
          format: 'v2',
          state: 'ready',
          encryptedMaterial: 'sealed',
          version: 'v1',
        })),
      },
      nginxCertificateReplicas: { findFirst: vi.fn(async () => undefined) },
    },
    insert: vi.fn(() => ({
      values: vi.fn(async (values: Record<string, unknown>) => {
        replicaWrites.push(values);
      }),
    })),
  } as any;
  const nodeDispatch = {
    resolveNodeId: vi.fn(async (id: string | null) => id ?? NODE_ID),
    isNodeConnected: vi.fn(() => session.connected),
  };
  const distribution = new NginxCertificateDistributionService(
    db,
    {} as never,
    configGenerator as never,
    nodeDispatch as never
  );
  vi.spyOn(distribution as any, 'decryptAsset').mockReturnValue({
    certificatePem: 'cert',
    keyPem: 'key',
    chainPem: null,
    version: 'v1',
    fingerprint: 'v1',
  });
  const service = new ProxyService(
    db,
    {} as any,
    { log: vi.fn().mockResolvedValue(undefined) } as any,
    {} as any,
    nodeDispatch as any,
    distribution
  );

  /** What each route meets: the certificate check of its delivery, then the push to the node. */
  const push = vi.fn(async (_hostId: string) => ({ success: true as boolean, error: undefined as string | undefined }));
  const rendered: Array<{ hostId: string; legacy: boolean }> = [];
  const failures: string[] = [];
  vi.spyOn(service as any, 'renderAndApplyHost').mockImplementation((async (host: any, certOptions: any) => {
    rendered.push({ hostId: host.id, legacy: !!certOptions?.legacy });
    try {
      if (!certOptions?.legacy) await distribution.prepareForHost(host);
      const result = await push(host.id);
      if (!result.success) throw new Error(result.error);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      throw error;
    }
    return { config: `# ${host.id}`, configOwnership: 'user_owned', epoch: 1, configs: new Map([[NODE_ID, '#']]) };
  }) as never);
  const cleanup = vi.spyOn(service as any, 'removeStaleConfigsOnNode').mockResolvedValue(undefined);

  return { service, node, session, push, rendered, failures, replicaWrites, cleanup };
}

describe('reconnect resync of an Nginx node', () => {
  it('stops at the node that dropped again mid-resync instead of asking for a daemon update on every route', async () => {
    const h = harness({ status: 'online', capabilities: [V2] });
    // The first route's push outlives the new session: the stream ends, the offline grace passes, and the registry
    // marks the node offline before the push is rejected.
    h.push.mockImplementationOnce(async () => {
      h.session.connected = false;
      h.node.status = 'offline';
      return { success: false, error: 'Node disconnected' };
    });

    await h.service.resyncAllHostsOnNode(NODE_ID);

    expect(h.rendered.map((entry) => entry.hostId)).toEqual([tlsRoute(1).id]);
    expect(h.failures).toEqual(['Node disconnected']);
    expect(h.failures.some((message) => message.includes('Update the selected Nginx daemon'))).toBe(false);
    expect(h.replicaWrites.filter((write) => write.status === 'daemon_update_required')).toEqual([]);
    // Not every route was applied: the stale config cleanup stays off until a full resync.
    expect(h.cleanup).toHaveBeenCalledWith(NODE_ID, expect.any(Map), 3);
  });

  it('renders TLS distribution paths for a v2 daemon whose stored status still reads offline', async () => {
    // A status write that raced the registration (the end of the previous stream's offline grace) left the row
    // offline while the new session is live.
    const h = harness({ status: 'offline', capabilities: [V2] });

    await h.service.resyncAllHostsOnNode(NODE_ID);

    expect(h.rendered).toHaveLength(3);
    expect(h.rendered.every((entry) => !entry.legacy)).toBe(true);
    expect(h.failures).toEqual([]);
    expect(h.cleanup).toHaveBeenCalledWith(NODE_ID, expect.any(Map), 0);
  });

  it('keeps legacy paths for a daemon without TLS distribution v2', async () => {
    const h = harness({ status: 'online', capabilities: [] });

    await h.service.resyncAllHostsOnNode(NODE_ID);

    expect(h.rendered).toHaveLength(3);
    expect(h.rendered.every((entry) => entry.legacy)).toBe(true);
  });
});

describe('TLS distribution check of the target node', () => {
  function distribution(node: { status: string; capabilities: string[] }, connected: boolean) {
    const replicaWrites: Array<Record<string, unknown>> = [];
    const db = {
      query: {
        nodes: {
          findFirst: vi.fn(async () => ({
            type: 'nginx',
            status: node.status,
            capabilities: { capabilities: node.capabilities },
          })),
        },
        nginxCertificateAssets: {
          findFirst: vi.fn(async () => ({
            id: 'asset-1',
            format: 'v2',
            state: 'ready',
            encryptedMaterial: 'sealed',
            version: 'v1',
          })),
        },
        nginxCertificateReplicas: { findFirst: vi.fn(async () => undefined) },
      },
      insert: vi.fn(() => ({
        values: vi.fn(async (values: Record<string, unknown>) => {
          replicaWrites.push(values);
        }),
      })),
    } as any;
    const dispatch = { resolveNodeId: vi.fn(async () => NODE_ID), isNodeConnected: vi.fn(() => connected) };
    const service = new NginxCertificateDistributionService(
      db,
      {} as never,
      configGenerator as never,
      dispatch as never
    );
    vi.spyOn(service as any, 'decryptAsset').mockReturnValue({
      certificatePem: 'cert',
      keyPem: 'key',
      chainPem: null,
      version: 'v1',
      fingerprint: 'v1',
    });
    return { service, replicaWrites };
  }

  async function failure(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('expected a refusal');
  }

  it('answers that the node is not connected, not that its v2 daemon needs an update', async () => {
    const { service, replicaWrites } = distribution({ status: 'offline', capabilities: [V2] }, false);

    const error = await failure(service.prepareForHost(tlsRoute(1)));

    expect(isNodeNotConnectedError(error)).toBe(true);
    expect((error as AppError).code).not.toBe('NGINX_TLS_DAEMON_UPDATE_REQUIRED');
    expect(replicaWrites).toEqual([]);
  });

  it('still asks for an update of a daemon without TLS distribution v2', async () => {
    const { service, replicaWrites } = distribution({ status: 'online', capabilities: [] }, true);

    const error = await failure(service.prepareForHost(tlsRoute(1)));

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('NGINX_TLS_DAEMON_UPDATE_REQUIRED');
    expect(replicaWrites.map((write) => write.status)).toEqual(['daemon_update_required']);
  });

  it('prepares the bundle for a connected v2 daemon whose stored status still reads offline', async () => {
    const { service } = distribution({ status: 'offline', capabilities: [V2] }, true);

    await expect(service.prepareForHost(tlsRoute(1))).resolves.toMatchObject({ nodeId: NODE_ID, version: 'v1' });
  });
});
