import { describe, expect, it } from 'vitest';
import { credentialIssuedBeforeEpoch, credentialsRevokedChannel } from './credential-epoch.js';

describe('credential epoch', () => {
  const reset = new Date('2026-12-01T12:00:00.000Z');

  it('refuses nothing for an account without a security reset', () => {
    expect(credentialIssuedBeforeEpoch(new Date('2020-01-01T00:00:00.000Z'), null)).toBe(false);
    expect(credentialIssuedBeforeEpoch(new Date('2020-01-01T00:00:00.000Z'), undefined)).toBe(false);
  });

  it('refuses credentials issued before the reset and accepts those issued at or after it', () => {
    expect(credentialIssuedBeforeEpoch(new Date(reset.getTime() - 1), reset)).toBe(true);
    expect(credentialIssuedBeforeEpoch(reset, reset)).toBe(false);
    expect(credentialIssuedBeforeEpoch(new Date(reset.getTime() + 1), reset.getTime())).toBe(false);
    expect(credentialIssuedBeforeEpoch('2026-11-30T00:00:00.000Z', reset.toISOString())).toBe(true);
  });

  it('treats a credential without a readable issue time as older than the reset', () => {
    expect(credentialIssuedBeforeEpoch(null, reset)).toBe(true);
    expect(credentialIssuedBeforeEpoch('not a date', reset)).toBe(true);
  });

  it('names a revocation channel per account', () => {
    expect(credentialsRevokedChannel('user-1')).not.toBe(credentialsRevokedChannel('user-2'));
  });
});
