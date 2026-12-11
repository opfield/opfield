import { describe, expect, it } from 'vitest';
import { quotaWindowDuration } from './inference-budget-policy.js';
import { poolBurnMultiplier } from './inference-pool-budget.js';

const now = new Date('2026-12-08T12:00:00.000Z');
const week = quotaWindowDuration('7d');

function reading(connectionId: string, remaining: number, options: { expired?: boolean } = {}) {
  const fetchedAt = new Date(now.getTime() - (options.expired ? 60 : 5) * 60_000);
  return {
    connectionId,
    dimension: '7d',
    modelBucket: null,
    remainingFraction: String(remaining),
    limitValue: null,
    resetAt: new Date(now.getTime() + 0.9 * week),
    fetchedAt,
    validUntil: new Date(fetchedAt.getTime() + 30 * 60_000),
  };
}

const accounts = [
  { connectionId: 'a', providerId: 'anthropic', accountExternalId: 'acc-a' },
  { connectionId: 'b', providerId: 'anthropic', accountExternalId: 'acc-b' },
];

describe('poolBurnMultiplier', () => {
  it('prices the pool from current readings when another account stopped syncing', () => {
    expect(poolBurnMultiplier(accounts, [reading('a', 0.9), reading('b', 0.7, { expired: true })], now)).toBe(1);
  });

  it('prices the pool from current readings when an account has no reading at all', () => {
    expect(poolBurnMultiplier(accounts, [reading('a', 0.9)], now)).toBe(1);
  });

  it('still counts a current reading of an exhausted account as lost capacity', () => {
    expect(poolBurnMultiplier(accounts, [reading('a', 0.9), reading('b', 0)], now)).toBeCloseTo(2);
  });

  it('keeps an exhausted window counted until its reset after the account stopped syncing', () => {
    expect(poolBurnMultiplier(accounts, [reading('a', 0.9), reading('b', 0, { expired: true })], now)).toBeCloseTo(2);
  });

  it('ignores a model window of the same reading that has already reset', () => {
    const reset = { ...reading('a', 0), modelBucket: 'fable', resetAt: new Date(now.getTime() - 60_000) };
    const pool = [{ ...accounts[0], modelIds: ['fable'] }];
    expect(poolBurnMultiplier(pool, [reading('a', 0.9), reset], now)).toBe(1);
  });

  it('stays at the ceiling when no account has a current reading', () => {
    expect(
      poolBurnMultiplier(accounts, [reading('a', 0.9, { expired: true }), reading('b', 0.7, { expired: true })], now)
    ).toBe(8);
  });
});
