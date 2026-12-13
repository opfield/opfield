import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { CloudSsoRevoker } from './cloud-link-sso-revoke.js';

const SUB = '0b6f1a52-6a51-4c5e-9d8e-0f3f4a2b7c11';

function revoker(opfieldAccountIssuers: string[], rows: Array<Record<string, unknown>> = []) {
  const where = vi.fn().mockResolvedValue(rows);
  const db = { select: vi.fn(() => ({ from: vi.fn(() => ({ where })) })) };
  const auth = { blockUserForOpfieldAccount: vi.fn().mockResolvedValue({ id: 'user-1' }) };
  const cloud = { recordSsoRevoke: vi.fn().mockResolvedValue(undefined) };
  const service = new CloudSsoRevoker({
    db: db as never,
    auth: auth as never,
    cloud,
    opfieldAccountIssuers: async () => opfieldAccountIssuers,
  });
  return { service, db, auth, cloud };
}

describe('sso-revoke: only the Opfield account issuer of this installation', () => {
  it('answers every subject of another issuer unknown without reading or blocking accounts', async () => {
    const { service, db, auth, cloud } = revoker(['https://account.opfield.dev/']);

    const answer = await service.revoke({
      issuer: 'https://id.customer.example',
      subjects: [SUB],
      reason: 'removed_from_team',
    });

    expect(answer).toEqual({ revoked: [], unknown: [SUB] });
    expect(db.select).not.toHaveBeenCalled();
    expect(auth.blockUserForOpfieldAccount).not.toHaveBeenCalled();
    expect(cloud.recordSsoRevoke).toHaveBeenCalledWith(expect.objectContaining({ foreignIssuer: true, blocked: 0 }));
  });

  it('refuses every issuer on an installation that never had an Opfield account', async () => {
    const { service, db } = revoker([]);

    const answer = await service.revoke({
      issuer: 'https://account.opfield.dev',
      subjects: [SUB],
      reason: 'removed_from_team',
    });

    expect(answer).toEqual({ revoked: [], unknown: [SUB] });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('blocks the subjects of its own Opfield account issuer, with or without a trailing slash', async () => {
    const { service, auth } = revoker(
      ['https://account.opfield.dev/'],
      [{ id: 'user-1', oidcSubject: SUB, email: 'ada@example.com', name: 'Ada', isBlocked: false, blockedBy: null }]
    );

    const answer = await service.revoke({
      issuer: 'https://account.opfield.dev',
      subjects: [SUB],
      reason: 'removed_from_team',
    });

    expect(answer).toEqual({ revoked: [{ sub: SUB, userId: 'user-1' }], unknown: [] });
    expect(auth.blockUserForOpfieldAccount).toHaveBeenCalledWith('user-1');
  });
});
