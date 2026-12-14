import { describe, expect, it, vi } from 'vitest';
import { assertProxyReferenceAccess } from './proxy-reference-access.js';

function dbReturning(rows: unknown[]) {
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => rows,
  };
  return { select: vi.fn(() => chain) } as any;
}

const CERT_ID = '11111111-1111-4111-8111-111111111111';
const CA_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_CA_ID = '33333333-3333-4333-8333-333333333333';
const activeServerCert = {
  id: CERT_ID,
  caId: CA_ID,
  status: 'active',
  type: 'tls-server',
  notAfter: new Date(Date.now() + 86_400_000),
  hasPrivateKey: 'encrypted',
  caIsSystem: false,
};

describe('proxy route reference access', () => {
  it('requires view access to a newly referenced SSL certificate, access list and template', async () => {
    const db = dbReturning([{ id: 'x' }]);
    await expect(assertProxyReferenceAccess(db, ['proxy:edit'], { sslCertificateId: 'cert-1' })).rejects.toMatchObject({
      statusCode: 403,
      details: { requiredScope: 'ssl:cert:view:cert-1' },
    });
    await expect(assertProxyReferenceAccess(db, ['proxy:edit'], { accessListId: 'acl-1' })).rejects.toMatchObject({
      statusCode: 403,
      details: { requiredScope: 'acl:view:acl-1' },
    });
    await expect(assertProxyReferenceAccess(db, ['proxy:edit'], { nginxTemplateId: 'tpl-1' })).rejects.toMatchObject({
      statusCode: 403,
      details: { requiredScope: 'proxy:templates:view:tpl-1' },
    });
    await expect(
      assertProxyReferenceAccess(db, ['ssl:cert:view:cert-1', 'acl:view', 'proxy:templates:view:tpl-1'], {
        sslCertificateId: 'cert-1',
        accessListId: 'acl-1',
        nginxTemplateId: 'tpl-1',
      })
    ).resolves.toBeUndefined();
  });

  it('skips unchanged and cleared references', async () => {
    const db = dbReturning([]);
    await expect(
      assertProxyReferenceAccess(
        db,
        [],
        { sslCertificateId: 'cert-1', accessListId: null, internalCertificateId: CERT_ID },
        { sslCertificateId: 'cert-1', accessListId: 'acl-1', internalCertificateId: CERT_ID }
      )
    ).resolves.toBeUndefined();
    expect(db.select).not.toHaveBeenCalled();
  });

  it('requires pki:cert:view on the certificate or its issuing CA, not key export', async () => {
    const attach = (scopes: string[], rows: unknown[] = [activeServerCert]) =>
      assertProxyReferenceAccess(dbReturning(rows), scopes, { internalCertificateId: CERT_ID });
    const denied = { statusCode: 403, details: { requiredScope: `pki:cert:view:${CERT_ID}` } };
    await expect(attach(['pki:cert:issue'])).rejects.toMatchObject(denied);
    await expect(attach([`pki:cert:view:${OTHER_CA_ID}`])).rejects.toMatchObject(denied);
    // The retired deploy name grants nothing by itself; migration 0294 stored pki:cert:view next to it.
    await expect(attach([`pki:cert:deploy:${CERT_ID}`])).rejects.toMatchObject(denied);
    await expect(attach([`pki:cert:view:${CERT_ID}`])).resolves.toBeUndefined();
    await expect(attach([`pki:cert:view:${CA_ID}`])).resolves.toBeUndefined();
    await expect(attach(['pki:cert:view'])).resolves.toBeUndefined();
    // Export implies view, so existing grants keep working.
    await expect(attach([`pki:cert:export:${CERT_ID}`])).resolves.toBeUndefined();
    // A caller without the scope cannot tell a missing certificate from a forbidden one.
    await expect(attach(['pki:cert:issue'], [])).rejects.toMatchObject(denied);
    await expect(attach(['pki:cert:view'], [])).rejects.toMatchObject({
      statusCode: 400,
      code: 'INTERNAL_CERTIFICATE_NOT_FOUND',
    });
  });

  it.each([
    ['a system CA leaf', { caIsSystem: true }],
    ['a client certificate', { type: 'tls-client' }],
    ['a revoked certificate', { status: 'revoked' }],
    ['an expired certificate', { notAfter: new Date(Date.now() - 1000) }],
    ['a certificate without a managed key', { hasPrivateKey: null }],
  ])('rejects %s', async (_label, overrides) => {
    await expect(
      assertProxyReferenceAccess(dbReturning([{ ...activeServerCert, ...overrides }]), ['pki:cert:export'], {
        internalCertificateId: CERT_ID,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INTERNAL_CERTIFICATE_NOT_ALLOWED' });
  });

  it('rejects references to missing resources', async () => {
    await expect(
      assertProxyReferenceAccess(dbReturning([]), ['acl:view'], { accessListId: 'missing' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'ACCESS_LIST_NOT_FOUND' });
  });
});
