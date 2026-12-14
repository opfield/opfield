import { AppError } from '@/middleware/error-handler.js';

/** How long one request to a Git host may take, the whole answer included. */
export const GIT_HOST_REQUEST_TIMEOUT_MS = 30_000;
/** The most of an answer Opfield reads from a Git host API. */
export const GIT_HOST_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

export interface GitHostFetchLimits {
  timeoutMs?: number;
  maxBytes?: number;
  /** Only the status and headers matter: the body is not read. */
  discardBody?: boolean;
  /** The error for an answer over `maxBytes`; a generic one by default. */
  tooLarge?: () => Error;
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * fetch for a Git host (GitHub, GitHub Enterprise, a generic Git server): the request and the reading of the answer
 * together end after `timeoutMs`, an answer that declares more than `maxBytes` is refused before it is read, and at
 * most `maxBytes` of it are read in any case. Returns a Response over the bytes read, so callers keep using json()
 * and text(). A timeout fails with 504 GIT_HOST_TIMEOUT, an oversized answer with 502 GIT_HOST_RESPONSE_TOO_LARGE
 * (or `tooLarge`); connection errors are thrown as fetch throws them.
 */
export async function fetchGitHost(
  url: string | URL,
  init: RequestInit = {},
  limits: GitHostFetchLimits = {}
): Promise<Response> {
  const timeoutMs = limits.timeoutMs ?? GIT_HOST_REQUEST_TIMEOUT_MS;
  const maxBytes = limits.maxBytes ?? GIT_HOST_RESPONSE_MAX_BYTES;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const tooLarge = () =>
    limits.tooLarge?.() ??
    new AppError(
      502,
      'GIT_HOST_RESPONSE_TOO_LARGE',
      `The Git host answered with more than ${Math.floor(maxBytes / (1024 * 1024)) || 1} MiB`
    );
  try {
    const response = await fetch(url, { ...init, signal });
    if (limits.discardBody || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return withBody(response, null);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body.cancel().catch(() => undefined);
      throw tooLarge();
    }
    return withBody(response, await readAtMost(response.body, maxBytes, tooLarge));
  } catch (error) {
    if (timeout.aborted && !(error instanceof AppError)) {
      throw new AppError(504, 'GIT_HOST_TIMEOUT', `The Git host did not answer within ${timeoutMs / 1000} seconds`);
    }
    throw error;
  }
}

async function readAtMost(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Error
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function withBody(response: Response, body: Uint8Array | null): Response {
  const headers = new Headers(response.headers);
  // The bytes are already decoded and complete.
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
    status: response.status < 200 ? 502 : response.status,
    statusText: response.statusText,
    headers,
  });
}
