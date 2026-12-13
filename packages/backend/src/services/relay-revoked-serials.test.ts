import { describe, expect, it } from 'vitest';
import { decodeRelayV1Message, encodeRelayV1Message } from '@/grpc/relay-proto.js';
import { relayPolicySnapshotContent } from './relay-policy-snapshot-content.js';
import { MAX_RELAY_REVOKED_SERIALS, newestRevokedSerials } from './relay-revoked-serials.js';

const at = (seconds: number) => new Date(seconds * 1000);

describe('revoked serials of the relay policy', () => {
  it('normalizes serials as relays read them from certificates, once each, in text order', () => {
    expect(
      newestRevokedSerials([
        { serial: '0A:BC:01', revokedAt: at(1) },
        { serial: 'abc01', revokedAt: at(2) },
        { serial: '00FF', revokedAt: at(3) },
        { serial: 'not-hex', revokedAt: at(4) },
      ])
    ).toEqual(['abc01', 'ff']);
  });

  it('keeps the newest revocations when there are more than a policy carries', () => {
    const rows = Array.from({ length: MAX_RELAY_REVOKED_SERIALS + 10 }, (_, index) => ({
      serial: (index + 1).toString(16),
      revokedAt: at(index),
    }));
    const serials = newestRevokedSerials(rows);
    expect(serials).toHaveLength(MAX_RELAY_REVOKED_SERIALS);
    // The ten oldest revocations (serials 1 to a) are the ones left out.
    expect(serials).not.toContain('1');
    expect(serials).not.toContain('a');
    expect(serials).toContain('b');
  });

  it('puts the serials into the signed policy payload only when there are any', () => {
    const input = {
      opfieldInstanceId: 'opfield-1',
      poolId: 'pool-1',
      relayInstanceId: 'relay-1',
      grantKeys: [],
      assignments: [],
      endpoints: [],
      routes: [],
      admission: {
        adaptiveAdmissionEnabled: false,
        proxyTargetPressurePercent: 80,
        databaseReservePercent: 10,
        hardPressurePercent: 95,
      },
      policyKeys: [],
      routePolicy: () => ({}),
      leaseGate: null,
      lease: null,
    };
    expect(relayPolicySnapshotContent(input)).not.toHaveProperty('revokedCertificateSerials');
    const content = relayPolicySnapshotContent({ ...input, revokedCertificateSerials: ['ff', 'abc01'] });
    expect(content).toMatchObject({ revokedCertificateSerials: ['abc01', 'ff'] });
    const payload = decodeRelayV1Message(
      'PolicyEnvelopePayload',
      encodeRelayV1Message('PolicyEnvelopePayload', { ...content, revision: '1' })
    );
    expect(payload).toMatchObject({ revokedCertificateSerials: ['abc01', 'ff'] });
  });
});
