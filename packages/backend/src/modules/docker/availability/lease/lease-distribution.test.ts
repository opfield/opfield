import { describe, expect, it } from 'vitest';
import { adoptableRotations } from './lease-distribution.js';

const link = (previousKeyId: string, keyId: string) => ({
  previousKeyId,
  keyId,
  publicKey: Buffer.alloc(32),
  publicKeyFingerprint: `sha256:${keyId}`,
  signature: Buffer.alloc(64),
});
const key = (keyId: string) => ({ keyId, publicKey: Buffer.alloc(32), publicKeyFingerprint: `sha256:${keyId}` });
// k0 -> k1 -> k2 -> k3 -> k4: k3 is active, k4 pending; k0 to k2 left verification.
const rotations = [link('k0', 'k1'), link('k1', 'k2'), link('k2', 'k3'), link('k3', 'k4')];
const policyKeys = [key('k3'), key('k4')];

describe('lease rotation links per daemon', () => {
  it('sends a daemon without key history only the links that introduce the keys it is handed', () => {
    expect(adoptableRotations({ rotations, policyKeys }, []).map((entry) => entry.keyId)).toEqual(['k3', 'k4']);
  });

  it('sends a daemon the chain from the keys it reported', () => {
    expect(adoptableRotations({ rotations, policyKeys }, ['k1']).map((entry) => entry.keyId)).toEqual([
      'k1',
      'k2',
      'k3',
      'k4',
    ]);
    expect(adoptableRotations({ rotations, policyKeys }, ['k2']).map((entry) => entry.keyId)).toEqual([
      'k2',
      'k3',
      'k4',
    ]);
  });

  it('keeps chain order and skips links between keys the daemon cannot reach', () => {
    const forked = [link('x0', 'x1'), ...rotations];
    expect(adoptableRotations({ rotations: forked, policyKeys }, ['k2']).map((entry) => entry.keyId)).toEqual([
      'k2',
      'k3',
      'k4',
    ]);
  });
});
