import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import type { DrizzleExecutor } from '@/db/client.js';
import { certificateAuthorities, certificates, pkiRevokedSerials } from '@/db/schema/index.js';
import { normalizeCertificateSerial } from '@/grpc/interceptors/auth.js';

/** Serials one relay policy carries; the newest revocations are kept (relays accept as many). */
export const MAX_RELAY_REVOKED_SERIALS = 100_000;

/**
 * Serials of revoked certificates of Opfield's own CAs (daemons and relays identify with them) that have not
 * expired: what the relay policy carries so a relay refuses those certificates without a CRL. Deleted revoked
 * certificates count until their notAfter, as on the CRL. Normalized like the serials relays read from peer
 * certificates, in text order so the policy content stays the same while nothing changes.
 */
export async function loadRevokedSystemCertificateSerials(db: DrizzleExecutor, now: Date): Promise<string[]> {
  const systemCas = db
    .select({ id: certificateAuthorities.id })
    .from(certificateAuthorities)
    .where(eq(certificateAuthorities.isSystem, true));
  const stored = await db
    .select({ serial: certificates.serialNumber, revokedAt: certificates.revokedAt })
    .from(certificates)
    .where(
      and(inArray(certificates.caId, systemCas), eq(certificates.status, 'revoked'), gt(certificates.notAfter, now))
    )
    .orderBy(desc(certificates.revokedAt))
    .limit(MAX_RELAY_REVOKED_SERIALS);
  const deleted = await db
    .select({ serial: pkiRevokedSerials.serialNumber, revokedAt: pkiRevokedSerials.revokedAt })
    .from(pkiRevokedSerials)
    .where(and(inArray(pkiRevokedSerials.caId, systemCas), gt(pkiRevokedSerials.notAfter, now)))
    .orderBy(desc(pkiRevokedSerials.revokedAt))
    .limit(MAX_RELAY_REVOKED_SERIALS);
  return newestRevokedSerials([...stored, ...deleted]);
}

/** The distinct normalized serials of the newest MAX_RELAY_REVOKED_SERIALS revocations, in text order. */
export function newestRevokedSerials(rows: Array<{ serial: string; revokedAt: Date | null }>): string[] {
  const newestFirst = [...rows].sort(
    (left, right) => (right.revokedAt?.getTime() ?? 0) - (left.revokedAt?.getTime() ?? 0)
  );
  const serials = new Set<string>();
  for (const { serial } of newestFirst) {
    if (serials.size >= MAX_RELAY_REVOKED_SERIALS) break;
    const normalized = normalizeCertificateSerial(serial);
    if (/^[0-9a-f]{1,40}$/.test(normalized)) serials.add(normalized);
  }
  return [...serials].sort();
}
