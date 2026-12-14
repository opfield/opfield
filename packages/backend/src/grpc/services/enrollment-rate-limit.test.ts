import { describe, expect, it } from 'vitest';
import {
  ENROLLMENT_BURST,
  ENROLLMENT_LOG_HOSTNAME_MAX,
  EnrollmentSourceLimiter,
  enrollmentSource,
  loggedHostname,
} from './enrollment-rate-limit.js';

describe('EnrollmentSourceLimiter', () => {
  it('allows a burst, then refills one enrollment a second', () => {
    const limiter = new EnrollmentSourceLimiter();
    for (let index = 0; index < ENROLLMENT_BURST; index++) expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('a', 0)).toBe(false);
    expect(limiter.take('a', 500)).toBe(false);
    expect(limiter.take('a', 1_000)).toBe(true);
    expect(limiter.take('a', 1_000)).toBe(false);
    // Refills up to the burst, not beyond.
    for (let index = 0; index < ENROLLMENT_BURST; index++) expect(limiter.take('a', 1_000_000)).toBe(true);
    expect(limiter.take('a', 1_000_000)).toBe(false);
  });

  it('tracks a bounded number of sources, forgetting the least recently seen', () => {
    const limiter = new EnrollmentSourceLimiter(1, 0, 2);
    expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('a', 0)).toBe(false);
    expect(limiter.take('b', 0)).toBe(true);
    expect(limiter.take('c', 0)).toBe(true);
    // a was dropped to make room and starts again with a full bucket.
    expect(limiter.take('a', 0)).toBe(true);
    // c is still known.
    expect(limiter.take('c', 0)).toBe(false);
  });
});

describe('enrollmentSource', () => {
  it.each([
    ['ipv4:198.51.100.7:40000', '198.51.100.7'],
    ['198.51.100.7:40000', '198.51.100.7'],
    ['ipv6:[2001:db8:1:2::5]:40000', '2001:db8:1:2::/64'],
    ['[2001:db8:1:2:ffff::1]:40000', '2001:db8:1:2::/64'],
    ['ipv4:198.51.100.7', '198.51.100.7'],
  ])('names the peer %s by its address', (peer, expected) => {
    expect(enrollmentSource(peer)).toBe(expected);
  });

  it('puts peers without an address into one shared source', () => {
    expect(enrollmentSource(undefined)).toBe(enrollmentSource(''));
  });
});

describe('loggedHostname', () => {
  it('keeps an ordinary hostname as it is', () => {
    expect(loggedHostname('node-1.example.com')).toBe('node-1.example.com');
  });

  it('cuts a hostname longer than a real one and notes its length', () => {
    const logged = loggedHostname('h'.repeat(100_000));
    expect(logged.length).toBeLessThan(ENROLLMENT_LOG_HOSTNAME_MAX + 40);
    expect(logged).toContain('(100000 characters)');
  });

  it('logs nothing for a hostname that is not a string', () => {
    expect(loggedHostname({ length: 5 })).toBe('');
  });
});
