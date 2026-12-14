import 'reflect-metadata';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeNodeArchiveTransfers } from '@/services/node-long-tasks.js';
import {
  acquireDockerArchiveTransferSlot,
  activeDockerArchiveTransfers,
  DOCKER_ARCHIVE_TRANSFERS_TOTAL,
} from './docker-archive-transfer-slots.js';
import {
  DOCKER_VOLUME_EXPORT_MAX_BYTES,
  DOCKER_VOLUME_EXPORT_STREAM_CAPABILITY,
  exportVolume,
  limitArchiveBytes,
} from './docker-volume-network-operations.js';

const relay = vi.hoisted(() => ({
  isConnected: vi.fn(() => true),
  readArtifact: vi.fn(),
}));

vi.mock('@/grpc/services/migration-transfer.js', () => ({ migrationTransferRelay: relay }));

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

function context(options: { streams: boolean; result?: Record<string, unknown> }) {
  const sendDockerVolumeCommand = vi.fn(
    async (_nodeId: string, _action: string, _payload: Record<string, unknown>, _timeoutMs?: number) =>
      options.result ?? { success: true }
  );
  return {
    sendDockerVolumeCommand,
    context: {
      db: {} as never,
      auditService: {} as never,
      nodeDispatch: { sendDockerVolumeCommand } as never,
      parseResult: (result: { success: boolean; error?: string }) => {
        if (!result.success) throw new Error(result.error);
        return result;
      },
      nodeHasCapability: (_nodeId: string, capability: string) =>
        options.streams && capability === DOCKER_VOLUME_EXPORT_STREAM_CAPABILITY,
    },
  };
}

afterEach(() => {
  relay.isConnected.mockReset().mockReturnValue(true);
  relay.readArtifact.mockReset();
  expect(activeDockerArchiveTransfers()).toEqual({ total: 0, buffered: 0 });
});

describe('volume export from a daemon that streams', () => {
  it('passes the archive through as the daemon sends it, holding a slot until it was read', async () => {
    const archive = gzipSync(Buffer.from('volume contents'));
    relay.readArtifact.mockReturnValue(streamOf(archive.subarray(0, 10), archive.subarray(10)));
    const { context: ctx, sendDockerVolumeCommand } = context({ streams: true });

    const stream = await exportVolume(ctx, 'node-1', 'data');

    expect(sendDockerVolumeCommand).toHaveBeenCalledWith(
      'node-1',
      'export-stream',
      expect.objectContaining({ name: 'data', maxBytes: DOCKER_VOLUME_EXPORT_MAX_BYTES, path: expect.any(String) }),
      expect.any(Number)
    );
    const streamId = sendDockerVolumeCommand.mock.calls[0]?.[2] as { path: string };
    expect(relay.readArtifact).toHaveBeenCalledWith({
      nodeId: 'node-1',
      migrationId: streamId.path,
      artifactId: 'volume-export',
    });
    expect(activeDockerArchiveTransfers().total).toBe(1);
    expect(activeNodeArchiveTransfers('node-1')).toHaveLength(1);

    expect(gunzipSync(await readAll(stream)).toString()).toBe('volume contents');
    expect(activeNodeArchiveTransfers('node-1')).toHaveLength(0);
  });

  it('frees the slot when the daemon cannot open the export', async () => {
    const { context: ctx } = context({ streams: true, result: { success: false, error: 'no such volume' } });
    await expect(exportVolume(ctx, 'node-1', 'missing')).rejects.toThrow('no such volume');
    expect(relay.readArtifact).not.toHaveBeenCalled();
  });

  it('frees the slot when the reader stops early', async () => {
    relay.readArtifact.mockReturnValue(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024));
        },
      })
    );
    const { context: ctx } = context({ streams: true });
    const stream = await exportVolume(ctx, 'node-1', 'data');
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
  });

  it('uses the old buffered export when the archive stream of the node is not connected', async () => {
    relay.isConnected.mockReturnValue(false);
    const { context: ctx, sendDockerVolumeCommand } = context({
      streams: true,
      result: { success: true, data: gzipSync(Buffer.from('old path')) },
    });
    const stream = await exportVolume(ctx, 'node-1', 'data');
    expect(sendDockerVolumeCommand.mock.calls[0]?.[1]).toBe('export');
    expect(gunzipSync(await readAll(stream)).toString()).toBe('old path');
  });
});

describe('volume export from an older daemon', () => {
  it('asks for the archive in one result with the size limit and returns it as a stream', async () => {
    const { context: ctx, sendDockerVolumeCommand } = context({
      streams: false,
      result: { success: true, data: gzipSync(Buffer.from('legacy volume')) },
    });

    const stream = await exportVolume(ctx, 'node-1', 'data');

    expect(sendDockerVolumeCommand).toHaveBeenCalledWith(
      'node-1',
      'export',
      { name: 'data', maxBytes: DOCKER_VOLUME_EXPORT_MAX_BYTES },
      expect.any(Number)
    );
    expect(relay.readArtifact).not.toHaveBeenCalled();
    expect(activeDockerArchiveTransfers()).toEqual({ total: 1, buffered: 1 });
    expect(gunzipSync(await readAll(stream)).toString()).toBe('legacy volume');
  });

  it('runs one buffered export at a time across nodes', async () => {
    const first = context({ streams: false, result: { success: true, data: gzipSync(Buffer.from('a')) } });
    const stream = await exportVolume(first.context, 'node-1', 'data');

    const second = context({ streams: false, result: { success: true, data: gzipSync(Buffer.from('b')) } });
    await expect(exportVolume(second.context, 'node-2', 'data')).rejects.toMatchObject({
      statusCode: 429,
      code: 'DOCKER_ARCHIVE_TRANSFER_BUSY',
    });
    expect(second.sendDockerVolumeCommand).not.toHaveBeenCalled();
    await readAll(stream);
  });

  it('refuses a result past the size limit', async () => {
    // A result that reports one byte over the limit, without holding 512 MiB in the test.
    const data = Object.defineProperty(Buffer.alloc(1), 'byteLength', { value: DOCKER_VOLUME_EXPORT_MAX_BYTES + 1 });
    const { context: ctx } = context({ streams: false, result: { success: true, data } });
    await expect(exportVolume(ctx, 'node-1', 'data')).rejects.toMatchObject({ statusCode: 413 });
  });
});

describe('limitArchiveBytes', () => {
  it('ends the stream with an error once more than the limit came through', async () => {
    const limited = limitArchiveBytes(streamOf(new Uint8Array(6), new Uint8Array(6)), 10);
    await expect(readAll(limited)).rejects.toMatchObject({ code: 'DOCKER_VOLUME_EXPORT_TOO_LARGE' });
  });

  it('passes an archive within the limit unchanged', async () => {
    const limited = limitArchiveBytes(streamOf(new Uint8Array([1, 2]), new Uint8Array([3])), 3);
    expect([...(await readAll(limited))]).toEqual([1, 2, 3]);
  });
});

describe('archive transfer slots', () => {
  it('allows one transfer per node and a few in total', () => {
    const releases = [acquireDockerArchiveTransferSlot('node-1')];
    expect(() => acquireDockerArchiveTransferSlot('node-1')).toThrow(
      expect.objectContaining({ statusCode: 429, code: 'DOCKER_ARCHIVE_TRANSFER_BUSY' })
    );
    for (let index = 2; index <= DOCKER_ARCHIVE_TRANSFERS_TOTAL; index++) {
      releases.push(acquireDockerArchiveTransferSlot(`node-${index}`));
    }
    expect(() => acquireDockerArchiveTransferSlot('node-other')).toThrow(expect.objectContaining({ statusCode: 429 }));

    releases[0]!();
    releases[0]!(); // a second release changes nothing
    expect(activeDockerArchiveTransfers().total).toBe(DOCKER_ARCHIVE_TRANSFERS_TOTAL - 1);
    releases.push(acquireDockerArchiveTransferSlot('node-1'));
    for (const release of releases) release();
  });
});
