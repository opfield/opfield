import { createHash, createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import type { DrizzleClient } from '@/db/client.js';
import { certificates } from '@/db/schema/index.js';
import { createChildLogger } from '@/lib/logger.js';
import type { CertService } from '@/modules/pki/cert.service.js';

const logger = createChildLogger('GrpcListenerKey');

/**
 * The identity daemons pin for Opfield's gRPC listener: "sha256:<hex>" of the certificate's SubjectPublicKeyInfo. It
 * stays the same while the listener keeps its key, whatever names and validity its certificate carries.
 */
export function certificateSpkiSha256(certificatePem: string | Buffer): string {
  const spki = new X509Certificate(certificatePem).publicKey.export({ type: 'spki', format: 'der' });
  return `sha256:${createHash('sha256').update(spki).digest('hex')}`;
}

/** A PKCS#8 PEM of a P-256 key, as the listener is issued with, or null. */
function p256Key(pem: string | null | undefined): string | null {
  if (!pem) return null;
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    // A usable private key derives its public half.
    createPublicKey(key);
    return key.export({ type: 'pkcs8', format: 'pem' }).toString();
  } catch {
    return null;
  }
}

function readKeyFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The key a reissued gRPC listener certificate keeps. Daemons pin the listener's key, so renewals, name changes and a
 * restore on another host (configuration export) certify the same key: the one installed next to the certificate, else
 * the one of the listener certificate Opfield's records hold as current. Null only when there is none (a new
 * installation), and then a new key is generated.
 */
export async function grpcListenerKeyToKeep(
  db: DrizzleClient,
  certService: Pick<CertService, 'getCertificatePrivateKey'>,
  keyPath: string
): Promise<string | null> {
  const installed = p256Key(readKeyFile(keyPath));
  if (installed) return installed;
  try {
    const [current] = await db
      .select({ id: certificates.id })
      .from(certificates)
      .where(
        and(
          eq(certificates.systemOwnerType, 'opfield_listener'),
          eq(certificates.systemOwnerId, 'grpc'),
          eq(certificates.systemLifecycleState, 'current')
        )
      )
      .limit(1);
    if (!current) return null;
    return p256Key(await certService.getCertificatePrivateKey(current.id));
  } catch (error) {
    logger.warn('Could not read the key of the current gRPC listener certificate; a new key is generated', {
      error: (error as Error).message,
    });
    return null;
  }
}
