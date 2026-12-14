/** Handlers of one stream that may still be running before the stream stops being read. */
export const STREAM_HANDLERS_HIGH_WATER = 64;
/** Handlers still running at which a stream stopped by the limit above is read again. */
export const STREAM_HANDLERS_LOW_WATER = 32;

export interface StreamHandlerLimits {
  highWater: number;
  lowWater: number;
}

/** The part of a gRPC server stream (a Node.js readable in flowing mode) the handlers below use. */
export interface PausableMessageStream<T> {
  on(event: 'data', listener: (message: T) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}

/**
 * Hand every message of a stream to `handle` as it arrives, like `stream.on('data', handle)`, and stop reading the
 * stream while `highWater` of its handlers still wait (on the database, mostly). Messages are not dropped and keep
 * their order: the stream buffers what it read, gRPC flow control then holds the peer's sends, and reading resumes
 * once the handlers are down to `lowWater`. A peer that sends faster than its messages are handled therefore slows
 * down to that pace instead of piling up handlers, memory and database work in this process.
 *
 * Only a pause this function made is undone here, so a stream paused by its owner stays paused.
 */
export function handleStreamMessages<T>(
  stream: PausableMessageStream<T>,
  handle: (message: T) => Promise<unknown> | undefined,
  limits: StreamHandlerLimits = { highWater: STREAM_HANDLERS_HIGH_WATER, lowWater: STREAM_HANDLERS_LOW_WATER }
): { running(): number; paused(): boolean } {
  let running = 0;
  let pausedHere = false;
  const settled = () => {
    running -= 1;
    if (pausedHere && running <= limits.lowWater) {
      pausedHere = false;
      stream.resume();
    }
  };
  stream.on('data', (message: T) => {
    const pending = handle(message);
    if (!pending) return;
    running += 1;
    if (!pausedHere && running >= limits.highWater) {
      pausedHere = true;
      stream.pause();
    }
    // The handler reports its own failures; this only counts it as done.
    pending.then(settled, settled);
  });
  return { running: () => running, paused: () => pausedHere };
}
