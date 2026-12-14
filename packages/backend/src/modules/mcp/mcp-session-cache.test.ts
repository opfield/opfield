import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoundedSessionMap } from './mcp-session-cache.js';

const groupOf = (key: string) => key.split(':session:')[0] ?? key;

afterEach(() => vi.useRealTimers());

describe('BoundedSessionMap', () => {
  it('never holds more than its size, dropping the least recently used entry first', () => {
    const map = new BoundedSessionMap<number>({ ttlMs: 60_000, maxEntries: 3, now: () => 0 });
    map.set('a', 1);
    map.set('b', 2);
    map.set('c', 3);
    expect(map.get('a')).toBe(1); // a is now the most recently used
    map.set('d', 4);
    expect(map.size).toBe(3);
    expect(map.has('b')).toBe(false);
    expect([map.has('a'), map.has('c'), map.has('d')]).toEqual([true, true, true]);
    map.clear();
  });

  it('keeps one token to its own share, so it cannot push out the sessions of others', () => {
    const map = new BoundedSessionMap<true>({ ttlMs: 60_000, maxEntries: 100, maxPerGroup: 4, groupOf, now: () => 0 });
    map.set('other:session:1', true);
    for (let index = 0; index < 50; index++) map.set(`busy:session:${index}`, true);
    expect(map.size).toBe(5);
    expect(map.has('other:session:1')).toBe(true);
    expect(map.has('busy:session:49')).toBe(true);
    expect(map.has('busy:session:45')).toBe(false);
    map.clear();
  });

  it('expires an entry a TTL after its last use and counts reads as use', () => {
    let now = 0;
    const map = new BoundedSessionMap<true>({ ttlMs: 1_000, maxEntries: 10, now: () => now });
    map.set('read', true);
    map.set('idle', true);
    now = 900;
    expect(map.get('read')).toBe(true);
    expect(map.has('idle')).toBe(true); // has() does not count as use
    now = 1_500;
    expect(map.has('idle')).toBe(false);
    expect(map.get('read')).toBe(true);
    map.clear();
  });

  it('removes expired entries on a timer, without a request scanning the map', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const map = new BoundedSessionMap<true>({ ttlMs: 1_000, maxEntries: 10, sweepIntervalMs: 500 });
    map.set('a', true);
    map.set('b', true);
    vi.setSystemTime(2_000);
    vi.advanceTimersByTime(500);
    expect(map.size).toBe(0);
    // An empty map holds no timer.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops the sweep timer when it is emptied and starts it again on the next entry', () => {
    vi.useFakeTimers();
    const map = new BoundedSessionMap<true>({ ttlMs: 1_000, maxEntries: 10 });
    map.set('a', true);
    expect(vi.getTimerCount()).toBe(1);
    map.delete('a');
    expect(vi.getTimerCount()).toBe(0);
    map.set('b', true);
    expect(vi.getTimerCount()).toBe(1);
    map.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
});
