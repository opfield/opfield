import '@/db/schema/index.js';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@/middleware/error-handler.js';
import { SSLService } from './ssl.service.js';

const CERT_ID = '33333333-3333-4333-8333-333333333333';
const HOST = {
  id: '22222222-2222-4222-8222-222222222222',
  nodeId: 'nginx-node',
  sslEnabled: true,
  sslCertificateId: CERT_ID,
  internalCertificateId: null,
};

function harness(refusal: Error) {
  const db = { query: { proxyHosts: { findMany: vi.fn().mockResolvedValue([HOST]) } } };
  const distribution = { deployLegacyCertificateForHost: vi.fn() };
  const service = new SSLService(db as never, {} as never, {} as never, {} as never, distribution as never);
  service.setProxyService({ resyncTlsHost: vi.fn().mockRejectedValue(refusal) } as never);
  const sync = () =>
    (service as any).resyncActiveProxyHosts(CERT_ID, 'user-1') as Promise<{
      synchronized: number;
      failures: Array<{ hostId: string; error: string }>;
    }>;
  return { sync, distribution };
}

describe('certificate delivery to the routes of an offline v2 Nginx node', () => {
  it('waits for the reconnect instead of recording a failure', async () => {
    const { sync, distribution } = harness(new AppError(409, 'NODE_NOT_CONNECTED', 'Node nginx-node is not connected'));

    await expect(sync()).resolves.toEqual({ synchronized: 0, failures: [] });
    expect(distribution.deployLegacyCertificateForHost).not.toHaveBeenCalled();
  });

  it('still pushes the certificate with the legacy command to a daemon without TLS distribution v2', async () => {
    const { sync, distribution } = harness(
      new AppError(
        409,
        'NGINX_TLS_DAEMON_UPDATE_REQUIRED',
        'Update the selected Nginx daemon before changing this TLS route'
      )
    );
    distribution.deployLegacyCertificateForHost.mockResolvedValue('delivered');

    await expect(sync()).resolves.toEqual({ synchronized: 1, failures: [] });
    expect(distribution.deployLegacyCertificateForHost).toHaveBeenCalledWith(HOST);
  });
});
