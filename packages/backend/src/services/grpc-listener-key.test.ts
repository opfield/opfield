import 'reflect-metadata';
import { createPrivateKey, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { x509 } from '@/lib/x509.js';
import { CAService } from '@/modules/pki/ca.service.js';
import { CertService } from '@/modules/pki/cert.service.js';
import { CryptoService } from './crypto.service.js';
import { certificateSpkiSha256, grpcListenerKeyToKeep } from './grpc-listener-key.js';

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };

function p256Pem(): string {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
}

async function testCa() {
  const keys = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: '01',
    name: 'CN=Test System CA',
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 3650 * 86_400_000),
    keys,
    signingAlgorithm: ECDSA,
    extensions: [new x509.BasicConstraintsExtension(true, 0, true)],
  });
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
  const privateKeyPem = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  return { certificatePem: certificate.toString('pem'), notAfter: certificate.notAfter, privateKeyPem };
}

async function certService() {
  const ca = await testCa();
  const caService = Object.assign(Object.create(CAService.prototype), {
    getCASigningMaterials: vi.fn().mockResolvedValue({
      ca: {
        id: 'ca-1',
        keyAlgorithm: 'ecdsa-p256',
        maxValidityDays: 3650,
        notAfter: ca.notAfter,
        subjectDn: 'CN=Test System CA',
        isSystem: true,
        certificatePem: ca.certificatePem,
      },
      privateKeyPem: ca.privateKeyPem,
    }),
  });
  const cryptoService = Object.assign(Object.create(CryptoService.prototype), {
    generateSerialNumber: () => randomBytes(8).toString('hex'),
    encryptPrivateKey: () => ({ encryptedPrivateKey: 'x', encryptedDek: 'y', dekIv: 'z' }),
  });
  const db = {
    insert: () => ({
      values: (values: Record<string, unknown>) => ({ returning: async () => [{ id: 'cert-1', ...values }] }),
    }),
  };
  return new CertService(db as never, cryptoService, caService, { log: vi.fn() } as never);
}

const listenerInput = (sans: string[]) =>
  ({
    caId: 'ca-1',
    type: 'tls-server',
    commonName: 'opfield-grpc',
    sans,
    keyAlgorithm: 'ecdsa-p256',
    validityDays: 365,
  }) as never;

describe('gRPC listener key continuity', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function keyFile(content: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'opfield-listener-key-'));
    dirs.push(dir);
    const path = join(dir, 'grpc-server.key');
    writeFileSync(path, content);
    return path;
  }

  it('reissues the listener certificate for the same key, so the identity daemons pin stays', async () => {
    const service = await certService();
    const key = p256Pem();
    const first = await service.issueCertificate(listenerInput(['localhost']), 'system', {
      allowSystem: true,
      privateKeyPem: key,
    });
    const renamed = await service.issueCertificate(listenerInput(['localhost', 'grpc.example.test']), 'system', {
      allowSystem: true,
      privateKeyPem: key,
    });
    expect(first.privateKeyPem).toBe(key);
    expect(certificateSpkiSha256(renamed.certificate.certificatePem)).toBe(
      certificateSpkiSha256(first.certificate.certificatePem)
    );
    expect(new X509Certificate(renamed.certificate.certificatePem).checkPrivateKey(createPrivateKey(key))).toBe(true);

    const fresh = await service.issueCertificate(listenerInput(['localhost']), 'system', { allowSystem: true });
    expect(certificateSpkiSha256(fresh.certificate.certificatePem)).not.toBe(
      certificateSpkiSha256(first.certificate.certificatePem)
    );
  });

  it('keeps the installed key, else the key of the current listener certificate', async () => {
    const installed = p256Pem();
    const recorded = p256Pem();
    const db = {
      select: () => {
        const query: any = Promise.resolve([{ id: 'listener-cert' }]);
        for (const method of ['from', 'where', 'limit']) query[method] = () => query;
        return query;
      },
    };
    const certs = { getCertificatePrivateKey: vi.fn().mockResolvedValue(recorded) };

    await expect(grpcListenerKeyToKeep(db as never, certs, keyFile(installed))).resolves.toBe(installed);
    expect(certs.getCertificatePrivateKey).not.toHaveBeenCalled();

    // Restored on another host: no key file yet, the records carry the key.
    await expect(grpcListenerKeyToKeep(db as never, certs, '/nonexistent/grpc-server.key')).resolves.toBe(recorded);
    expect(certs.getCertificatePrivateKey).toHaveBeenCalledWith('listener-cert');

    // A key of another kind is not certified as the listener's.
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    certs.getCertificatePrivateKey.mockResolvedValue(null);
    await expect(grpcListenerKeyToKeep(db as never, certs, keyFile(rsa))).resolves.toBeNull();
  });
});
