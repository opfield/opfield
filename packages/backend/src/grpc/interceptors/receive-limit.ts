import { ServerInterceptingCall, type ServerInterceptor } from '@grpc/grpc-js';
import { createChildLogger } from '@/lib/logger.js';
import { getPeerCertificateSocket } from './auth.js';

const logger = createChildLogger('GrpcReceiveLimit');

/** What a client without a verified certificate may send in one message (the relay front allows the same). */
export const ANONYMOUS_MAX_MESSAGE_BYTES = 1024 * 1024;
/**
 * What a daemon's command stream may carry in one message until its registration succeeded: the reports a daemon
 * sends unprompted right after its Register (a relay's runtime status with thousands of lease keys, the health report
 * of a node with many containers) fit, so a large one does not end the stream while the registration is checked. What
 * the stream holds meanwhile is bounded by weight (control.ts).
 */
export const REGISTRATION_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
/** Every other stream of an enrolled daemon: migration chunks of 1 MiB with their fields, log entries. */
export const STREAM_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

const COMMAND_STREAM_METHOD = /^\/[A-Za-z0-9_.]+\.NodeControl\/CommandStream$/;

let warnedUnenforceable = false;
let warnedUnraisable = false;

interface DecoderHolder {
  decoder?: { maxReadMessageLength?: unknown };
  /** The limit on a message after decompression (a gzip message under the limit can expand to far more). */
  maxReceiveMessageSize?: unknown;
}

/** Raises the limit of a call (to what its client may send once registered); set per intercepted call. */
const raisers = new WeakMap<object, () => void>();

/** A TLS client certificate was presented and verified against the system CA (daemons and relays always do). */
function presentsVerifiedCertificate(call: unknown): boolean {
  return getPeerCertificateSocket(call)?.authorized === true;
}

function enforceable(
  holder: DecoderHolder
): holder is { decoder: { maxReadMessageLength: number }; maxReceiveMessageSize: number } {
  return (
    !!holder.decoder &&
    typeof holder.decoder.maxReadMessageLength === 'number' &&
    typeof holder.maxReceiveMessageSize === 'number'
  );
}

/** Sets the call's limit on the wire size (checked on the length prefix) and on the decompressed size. */
function applyLimit(holder: DecoderHolder, limit: number): void {
  if (!enforceable(holder)) return;
  holder.decoder.maxReadMessageLength = limit;
  holder.maxReceiveMessageSize = limit;
}

/**
 * Receive limit per call. The server-wide limit has to fit the biggest messages of enrolled daemons (command
 * results with file reads), but a client that presents no verified certificate (anyone on the internet: Enroll,
 * RenewCertificate and Redeem are reachable without one, and the streams reject such clients only after reading
 * their first message) may send at most 1 MiB. With a verified certificate (an enrolled daemon, or the relay that
 * forwards every call in relay-only mode) the command stream takes 1 MiB until its registration succeeded
 * (raiseReceiveLimit), every other stream STREAM_MAX_MESSAGE_BYTES. grpc-js has no per-method option, so the limit
 * is set on the decoder of the call, which checks it on the length prefix before it buffers the message, and on the
 * call's limit for the decompressed size. Unary methods are small for everyone: their requests carry a token, a CSR
 * or an access code.
 */
export function receiveLimitInterceptor(authenticatedMaxBytes: number): ServerInterceptor {
  return (methodDescriptor, call) => {
    const verifiedStream = methodDescriptor.requestStream && presentsVerifiedCertificate(call);
    const commandStream = verifiedStream && COMMAND_STREAM_METHOD.test(methodDescriptor.path ?? '');
    const limit = !verifiedStream
      ? ANONYMOUS_MAX_MESSAGE_BYTES
      : commandStream
        ? REGISTRATION_MAX_MESSAGE_BYTES
        : Math.min(STREAM_MAX_MESSAGE_BYTES, authenticatedMaxBytes);
    const holder = call as unknown as DecoderHolder;
    if (enforceable(holder)) {
      applyLimit(holder, limit);
    } else if (!warnedUnenforceable) {
      warnedUnenforceable = true;
      logger.error(
        'gRPC receive limit per call cannot be applied: the grpc-js call has no message decoder or size limit'
      );
    }
    const intercepted = new ServerInterceptingCall(call);
    if (commandStream) raisers.set(intercepted, () => applyLimit(holder, authenticatedMaxBytes));
    return intercepted;
  };
}

/**
 * Lets a daemon's command stream carry its large messages (command results) once its registration succeeded. The
 * handler's stream holds the call the interceptor returned. Reports whether the limit was raised.
 */
export function raiseReceiveLimit(stream: unknown): boolean {
  const call = (stream as { call?: unknown } | null)?.call;
  const raise = call && typeof call === 'object' ? raisers.get(call) : undefined;
  if (raise) {
    raise();
    return true;
  }
  if (!warnedUnraisable) {
    warnedUnraisable = true;
    logger.error('gRPC receive limit of a registered command stream cannot be raised: its call is not known');
  }
  return false;
}
