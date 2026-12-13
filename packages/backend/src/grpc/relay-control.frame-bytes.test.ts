import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { frameBytes, RelayResumePath } from './relay-control.client.js';
import { MAX_RECORDS_PER_FRAME, MalformedRecordError, type PathEnd, parseFrame } from './relay-resume.js';

const MAX_FRAME = 64 * 1024;

function resumePath() {
  const stream = Object.assign(new EventEmitter(), { cancel: vi.fn(), write: vi.fn(() => true), end: vi.fn() });
  const path = new RelayResumePath(stream as never, MAX_FRAME, 'relay-1', null, () => undefined);
  const frames: Buffer[] = [];
  const ends: PathEnd[] = [];
  const attach = () =>
    path.attach({
      frame: (frame) => frames.push(frame),
      ended: (end) => ends.push(end),
      drained: () => undefined,
      laneLost: () => undefined,
    });
  return { stream, attach, frames, ends };
}

describe('frames a relay sends on a resume path', () => {
  it('refuses a frame over the negotiated size before it reaches the session', () => {
    const { stream, attach, frames, ends } = resumePath();
    attach();
    stream.emit('data', { data: { data: Buffer.alloc(16 * 1024 * 1024, 0x05) } });
    expect(frames).toHaveLength(0);
    expect(ends).toEqual([{ error: expect.any(Error), terminal: true }]);
    expect(stream.cancel).toHaveBeenCalled();
    // A path that ended takes no more frames.
    stream.emit('data', { data: { data: Buffer.alloc(16, 0x05) } });
    expect(frames).toHaveLength(0);
  });

  it('ends a path that queues more than its share before the session attaches it', () => {
    const { stream, attach, frames, ends } = resumePath();
    for (let index = 0; index < 64; index += 1) stream.emit('data', { data: { data: Buffer.alloc(MAX_FRAME, 1) } });
    attach();
    expect(frames.length).toBeLessThanOrEqual(16);
    expect(ends).toEqual([{ error: expect.any(Error) }]);
  });

  it('hands frames within the size to the session', () => {
    const { stream, attach, frames, ends } = resumePath();
    stream.emit('data', { data: { data: Buffer.alloc(MAX_FRAME, 1) } });
    attach();
    stream.emit('data', { data: { data: Buffer.alloc(10, 1) } });
    expect(frames.map((frame) => frame.byteLength)).toEqual([MAX_FRAME, 10]);
    expect(ends).toEqual([]);
  });

  it('decodes at most the capped number of records of one frame', () => {
    // A 1 MiB frame of 0x05 bytes would be a million records.
    expect(() => parseFrame(Buffer.alloc(1024 * 1024, 0x05))).toThrow(MalformedRecordError);
    expect(() => parseFrame(Buffer.alloc(MAX_RECORDS_PER_FRAME + 1, 0x05))).toThrow(MalformedRecordError);
    expect(parseFrame(Buffer.alloc(MAX_RECORDS_PER_FRAME, 0x05))).toHaveLength(MAX_RECORDS_PER_FRAME);
  });
});

describe('frameBytes', () => {
  it('hands a received frame on without copying it', () => {
    const decoded = Buffer.from('relay frame payload');
    expect(frameBytes(decoded)).toBe(decoded);

    const backing = new Uint8Array(64).fill(7);
    const view = backing.subarray(8, 40);
    const bytes = frameBytes(view);
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes.byteLength).toBe(32);
    backing[8] = 9;
    expect(bytes[0]).toBe(9);
  });
});
