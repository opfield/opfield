import { performance } from 'node:perf_hooks';
import bcrypt from 'bcryptjs';
import { describe, expect, it } from 'vitest';
import { defaultPasswordHashWorkers, PasswordHashPool } from './password-hash-pool.js';

describe('PasswordHashPool', () => {
  it('hashes and compares passwords in worker threads', async () => {
    const pool = new PasswordHashPool(2, 4);
    const hash = await pool.hash('correct horse', 4);
    expect(hash).toMatch(/^\$2[aby]\$04\$/);
    await expect(pool.compare('correct horse', hash)).resolves.toBe(true);
    await expect(pool.compare('wrong horse', hash)).resolves.toBe(false);
    // Hashes made elsewhere (stored passwords) compare the same way.
    await expect(pool.compare('stored', bcrypt.hashSync('stored', 4))).resolves.toBe(true);
    expect(pool.load()).toEqual({ running: 0, queued: 0 });
  });

  it('refuses a check at once with 503 when the workers are busy and the queue is full', async () => {
    const pool = new PasswordHashPool(1, 2);
    const accepted = [pool.hash('a', 8), pool.hash('b', 8), pool.hash('c', 8)];
    await expect(pool.compare('d', '$2b$04$abcdefghijklmnopqrstuu')).rejects.toMatchObject({
      statusCode: 503,
      code: 'PASSWORD_CHECKS_BUSY',
      details: { retryAfterSeconds: 1 },
    });
    expect(pool.load()).toEqual({ running: 1, queued: 2 });
    await expect(Promise.all(accepted)).resolves.toHaveLength(3);
    // Room again once the queue drained.
    await expect(pool.compare('a', await accepted[0]!)).resolves.toBe(true);
  });

  it('lets hashing an administrator asked for wait for a worker, outside the queue sign-in checks share', async () => {
    const pool = new PasswordHashPool(1, 1);
    const running = pool.hash('running', 8);
    const queued = pool.hash('queued', 4);
    // Sign-in checks are refused once the queue is full; work with `wait` is not, and takes no place in it.
    await expect(pool.compare('x', '$2b$04$abcdefghijklmnopqrstuu')).rejects.toMatchObject({ statusCode: 503 });
    const waiting = [pool.hash('token-1', 4, { wait: true }), pool.hash('token-2', 4, { wait: true })];
    expect(pool.load()).toEqual({ running: 1, queued: 3 });
    await expect(pool.compare('x', '$2b$04$abcdefghijklmnopqrstuu')).rejects.toMatchObject({ statusCode: 503 });
    const hashes = await Promise.all([running, queued, ...waiting]);
    await expect(pool.compare('token-2', hashes[3]!, { wait: true })).resolves.toBe(true);
    // The sign-in queue has room again.
    await expect(pool.compare('queued', hashes[1]!)).resolves.toBe(true);
    expect(pool.load()).toEqual({ running: 0, queued: 0 });
  });

  it('keeps the event loop free while it hashes', async () => {
    const pool = new PasswordHashPool(2, 4);
    await pool.hash('warm up', 4);
    const before = performance.eventLoopUtilization();
    await Promise.all([pool.hash('first', 12), pool.hash('second', 12)]);
    const utilization = performance.eventLoopUtilization(before).utilization;
    // Hashing on the loop itself keeps it busy nearly the whole time.
    expect(utilization).toBeLessThan(0.5);
  });

  it('sizes itself to at most four workers and leaves a CPU to the event loop', () => {
    expect(defaultPasswordHashWorkers(1)).toBe(1);
    expect(defaultPasswordHashWorkers(2)).toBe(1);
    expect(defaultPasswordHashWorkers(4)).toBe(3);
    expect(defaultPasswordHashWorkers(32)).toBe(4);
  });
});
