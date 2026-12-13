import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../interceptors/auth.js', () => ({
  extractDaemonCertificateIdentity: () => ({ nodeId: 'node-1', serialNumber: 'aa' }),
  normalizeCertificateSerial: (value: string | null) => value,
}));
vi.mock('../node-certificate.js', () => ({ matchEnrolledNodeCertificate: () => true }));

const { createLogStreamHandlers, MAX_UNKNOWN_HOST_IDS } = await import('./log-stream.js');
const { logRelay } = await import('@/modules/monitoring/log-relay.service.js');
const { nodes } = await import('@/db/schema/index.js');

const OWNED_HOST = '00000000-0000-4000-8000-000000000001';

function harness() {
  const connected = { connectionId: 'connection-1', logStream: null as unknown };
  let hostLookups = 0;
  let lookingUp = '';
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === nodes) return [{ certificateSerial: 'aa', status: 'online', type: 'nginx' }];
            hostLookups += 1;
            return lookingUp === OWNED_HOST ? [{ id: OWNED_HOST }] : [];
          },
        }),
      }),
    }),
  };
  const stream = Object.assign(new EventEmitter(), { end: vi.fn() });
  const deps = { db, registry: { getNode: () => connected } };
  createLogStreamHandlers(deps as never).StreamLogs(stream as never);
  const opened = async () => {
    for (let attempt = 0; attempt < 50 && connected.logStream !== stream; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(connected.logStream).toBe(stream);
  };
  const send = async (hostId: string) => {
    lookingUp = hostId;
    stream.emit('data', { entry: { hostId, timestamp: 't', raw: 'GET / HTTP/1.1', logType: 'access' } });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { stream, opened, send, lookups: () => hostLookups };
}

describe('nginx log stream', () => {
  it('closes a stream after it named the capped number of hosts its node does not serve', async () => {
    const { stream, opened, send, lookups } = harness();
    await opened();
    for (let index = 0; index < 1000; index += 1) {
      await send(`00000000-0000-4000-9000-${index.toString(16).padStart(12, '0')}`);
    }
    expect(stream.end).toHaveBeenCalled();
    // After the stream closed, later entries are not looked up.
    expect(lookups()).toBe(MAX_UNKNOWN_HOST_IDS);
  });

  it('keeps a stream that names one host it no longer serves, and looks the host up once per cache period', async () => {
    const { stream, opened, send, lookups } = harness();
    await opened();
    for (let index = 0; index < 1000; index += 1) await send('00000000-0000-4000-9000-0000000000ff');
    expect(stream.end).not.toHaveBeenCalled();
    expect(lookups()).toBe(1);
  });

  it('relays the entries of a host its node serves', async () => {
    const { stream, opened, send } = harness();
    const relayed: unknown[] = [];
    const listener = (entry: unknown) => relayed.push(entry);
    logRelay.on('log', listener);
    try {
      await opened();
      await send(OWNED_HOST);
      expect(relayed).toEqual([expect.objectContaining({ nodeId: 'node-1', hostId: OWNED_HOST })]);
      expect(stream.end).not.toHaveBeenCalled();
    } finally {
      logRelay.off('log', listener);
    }
  });
});
