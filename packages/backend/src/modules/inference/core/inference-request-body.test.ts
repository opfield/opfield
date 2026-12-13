import { readFileSync } from 'node:fs';
import { deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeInferenceRequestBody, MAX_DECOMPRESSED_JSON_BODY_BYTES } from './inference-request-body.js';

const json = Buffer.from(JSON.stringify({ model: 'gpt-5.5', input: 'continue' }));
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');

describe('inference request body decoding', () => {
  it('passes identity bodies through and decodes zstd, gzip and deflate', async () => {
    expect(text(await decodeInferenceRequestBody(json, undefined))).toBe(json.toString());
    expect(text(await decodeInferenceRequestBody(json, 'identity'))).toBe(json.toString());
    expect(text(await decodeInferenceRequestBody(zstdCompressSync(json), 'zstd'))).toBe(json.toString());
    expect(text(await decodeInferenceRequestBody(gzipSync(json), 'gzip'))).toBe(json.toString());
    expect(text(await decodeInferenceRequestBody(deflateSync(json), 'deflate'))).toBe(json.toString());
    expect(text(await decodeInferenceRequestBody(deflateRawSync(json), 'deflate'))).toBe(json.toString());
  });

  it('refuses unknown and stacked encodings', async () => {
    await expect(decodeInferenceRequestBody(json, 'br')).rejects.toMatchObject({ status: 400 });
    await expect(decodeInferenceRequestBody(json, 'gzip, zstd')).rejects.toMatchObject({ status: 400 });
    await expect(decodeInferenceRequestBody(json, 'gzip')).rejects.toBeDefined();
  });

  it('stops a body that expands past the cap without blocking the event loop', async () => {
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(512 * 1024);
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 1);
    const startedAt = performance.now();
    await expect(decodeInferenceRequestBody(bomb, 'gzip')).rejects.toMatchObject({
      status: 413,
      code: 'request_too_large',
    });
    clearInterval(ticker);
    // Stopped near the cap, long before the 64 MiB the body would expand to.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(ticks).toBeGreaterThan(0);

    const zstdBomb = zstdCompressSync(Buffer.alloc(MAX_DECOMPRESSED_JSON_BODY_BYTES + 1));
    await expect(decodeInferenceRequestBody(zstdBomb, 'zstd')).rejects.toMatchObject({ status: 413 });
    const fits = zstdCompressSync(Buffer.alloc(MAX_DECOMPRESSED_JSON_BODY_BYTES));
    expect((await decodeInferenceRequestBody(fits, 'zstd')).byteLength).toBe(MAX_DECOMPRESSED_JSON_BODY_BYTES);
  });

  it('decodes request bodies without synchronous decompression', () => {
    const sources = ['./inference-request-body.ts', './inference-core-proxy.service.ts'].map((path) =>
      readFileSync(new URL(path, import.meta.url), 'utf8')
    );
    for (const source of sources) {
      expect(source).not.toMatch(/\b(?:gunzip|inflate|inflateRaw|unzip|zstdDecompress|brotliDecompress)Sync\b/);
    }
  });
});
