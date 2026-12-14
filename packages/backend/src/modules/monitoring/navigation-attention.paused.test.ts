import { describe, expect, it } from 'vitest';
import { toObjectStorageConnectionView } from '@/modules/object-storage/object-storage-connection-view.js';
import { healthNavigationAttention } from './navigation-attention.js';

const storedOffline = {
  id: 'storage-1',
  name: 'app-files',
  slug: 'app-files',
  provider: 'minio',
  description: null,
  tags: [],
  endpoint: 'https://files.example',
  region: null,
  accessKeyId: 'key',
  defaultBucket: null,
  forcePathStyle: true,
  host: null,
  port: null,
  username: null,
  basePath: null,
  implicitTls: false,
  encryptedConfig: '',
  healthStatus: 'offline' as const,
  lastHealthCheckAt: new Date('2026-12-09T10:00:00.000Z'),
  lastError: 'connect ECONNREFUSED',
  healthHistory: [],
  folderId: null,
  sortOrder: 0,
  createdById: 'user-1',
  updatedById: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-09T10:00:00.000Z'),
  origin: 'managed' as const,
};

function cluster(status: string) {
  return {
    id: 'cluster-1',
    nodeId: 'node-1',
    engine: 'minio',
    version: 'RELEASE.2026',
    storageSizeBytes: 1024,
    runtimeConfig: {},
    publishedPort: null,
    publishS3: false,
    status,
    lastError: null,
    writesFrozenAt: null,
  };
}

const view = (status: string | null) =>
  toObjectStorageConnectionView(storedOffline as never, {}, false, false, status ? (cluster(status) as never) : null);

describe('Storage sidebar indicator and paused managed storage', () => {
  it('shows paused storage not checked and gives no red dot for it', () => {
    const paused = view('paused');

    expect(paused).toMatchObject({ healthStatus: 'unknown', lastError: null, managed: { status: 'paused' } });
    expect(healthNavigationAttention([paused])).toBeNull();
  });

  it('keeps the red dot for running storage that is offline', () => {
    for (const status of ['ready', 'stopped', 'error', null]) {
      const running = view(status);
      expect(running.healthStatus).toBe('offline');
      expect(running.lastError).toBe('connect ECONNREFUSED');
      expect(healthNavigationAttention([running, view('paused')])).toBe('critical');
    }
  });

  it('gives no red dot for a database its view shows not checked while paused', () => {
    // The database view (core) shows a paused managed database `unknown`, as storage above.
    expect(healthNavigationAttention([{ healthStatus: 'unknown' }, { healthStatus: 'online' }])).toBeNull();
    expect(healthNavigationAttention([{ healthStatus: 'unknown' }, { healthStatus: 'offline' }])).toBe('critical');
  });
});
