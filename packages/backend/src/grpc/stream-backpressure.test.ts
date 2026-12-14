import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { handleStreamMessages } from './stream-backpressure.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('handleStreamMessages', () => {
  it('stops reading a stream while its handlers are at the limit and reads on, in order, once they finish', async () => {
    const stream = new PassThrough({ objectMode: true, highWaterMark: 4 });
    const seen: number[] = [];
    const pending: Array<() => void> = [];
    const state = handleStreamMessages<number>(
      stream,
      (message) => {
        seen.push(message);
        const { promise, resolve } = deferred();
        pending.push(resolve);
        return promise;
      },
      { highWater: 3, lowWater: 1 }
    );

    for (let message = 1; message <= 10; message += 1) stream.write(message);
    await tick();
    // Three handlers wait: the stream is paused and the other messages stay buffered, none dropped.
    expect(seen).toEqual([1, 2, 3]);
    expect(state.paused()).toBe(true);
    expect(stream.isPaused()).toBe(true);

    pending.shift()!();
    await tick();
    // Two still wait: above the low-water mark, so the stream stays paused.
    expect(seen).toEqual([1, 2, 3]);

    // Down to one: read again, until three wait once more.
    pending.shift()!();
    await tick();
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(state.running()).toBe(3);
    expect(state.paused()).toBe(true);

    while (pending.length > 0) {
      pending.shift()!();
      await tick();
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(state.running()).toBe(0);
    expect(state.paused()).toBe(false);
  });

  it('counts a failed handler as finished', async () => {
    const stream = new PassThrough({ objectMode: true });
    const state = handleStreamMessages<number>(stream, () => Promise.reject(new Error('handled elsewhere')), {
      highWater: 1,
      lowWater: 0,
    });
    stream.write(1);
    stream.write(2);
    await tick();
    await tick();
    expect(state.running()).toBe(0);
    expect(state.paused()).toBe(false);
  });

  it('leaves the stream flowing for messages handled at once', async () => {
    const stream = new PassThrough({ objectMode: true });
    let handled = 0;
    const state = handleStreamMessages<number>(
      stream,
      () => {
        handled += 1;
        return undefined;
      },
      { highWater: 1, lowWater: 0 }
    );
    for (let message = 0; message < 50; message += 1) stream.write(message);
    await tick();
    expect(handled).toBe(50);
    expect(state.paused()).toBe(false);
  });

  it('does not resume a stream its owner paused', async () => {
    const stream = new PassThrough({ objectMode: true });
    const { promise, resolve } = deferred();
    handleStreamMessages<number>(stream, () => promise, { highWater: 5, lowWater: 0 });
    stream.write(1);
    await tick();
    stream.pause();
    resolve();
    await tick();
    expect(stream.isPaused()).toBe(true);
  });
});
