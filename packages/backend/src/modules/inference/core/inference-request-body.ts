import type { Transform } from 'node:stream';
import { createGunzip, createInflate, createInflateRaw, createZstdDecompress } from 'node:zlib';
import { getEnvironmentSettingsSnapshot } from '@/modules/settings/environment-settings.service.js';
import { InferenceProtocolError } from '../protocol/inference-protocol.error.js';

/**
 * A compressed JSON body (Codex sends its Responses HTTP fallback with zstd) is decompressed as a stream on the zlib
 * thread pool and refused as soon as its output passes this size, so a small compressed body cannot block the event
 * loop or take memory far beyond what a request is allowed.
 */
export const MAX_DECOMPRESSED_JSON_BODY_BYTES = 8 * 1024 * 1024;

const OUTPUT_CHUNK_BYTES = 64 * 1024;

class DecompressedBodyTooLarge extends Error {}

function decompress(raw: Uint8Array, decoder: Transform, maxOutputBytes: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (error: Error | null) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, size));
    };
    decoder.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxOutputBytes) {
        settle(new DecompressedBodyTooLarge());
        decoder.destroy();
        return;
      }
      chunks.push(chunk);
    });
    decoder.on('error', (error) => settle(error));
    decoder.on('end', () => settle(null));
    decoder.end(raw);
  });
}

function decoderFor(encoding: string, raw: boolean): Transform | null {
  const options = { chunkSize: OUTPUT_CHUNK_BYTES };
  if (encoding === 'zstd') return createZstdDecompress(options);
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip(options);
  if (encoding === 'deflate') return raw ? createInflateRaw(options) : createInflate(options);
  return null;
}

/** The request body as sent before its Content-Encoding (identity, zstd, gzip or deflate). */
export async function decodeInferenceRequestBody(
  raw: Uint8Array,
  contentEncoding: string | undefined
): Promise<Uint8Array> {
  const maxBodyBytes = getEnvironmentSettingsSnapshot().requestLimits.inferenceHttpBodyMaxBytes;
  if (raw.byteLength > maxBodyBytes) {
    throw new InferenceProtocolError(413, 'request_too_large', 'Request body is too large');
  }
  const encoding = (contentEncoding ?? '').trim().toLowerCase();
  if (!encoding || encoding === 'identity') return raw;
  const decoder = encoding.includes(',') ? null : decoderFor(encoding, false);
  if (!decoder) {
    throw new InferenceProtocolError(400, 'invalid_request_error', `Unsupported content-encoding: ${encoding}`);
  }

  const maxOutputBytes = Math.min(maxBodyBytes, MAX_DECOMPRESSED_JSON_BODY_BYTES);
  try {
    try {
      return await decompress(raw, decoder, maxOutputBytes);
    } catch (error) {
      // "deflate" is meant to be zlib-wrapped, but some clients send raw deflate.
      if (encoding !== 'deflate' || error instanceof DecompressedBodyTooLarge) throw error;
      return await decompress(raw, decoderFor(encoding, true) as Transform, maxOutputBytes);
    }
  } catch (error) {
    if (error instanceof DecompressedBodyTooLarge) {
      throw new InferenceProtocolError(413, 'request_too_large', 'Decompressed request body is too large');
    }
    throw error;
  }
}
