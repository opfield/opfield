import type { DrizzleExecutor } from '@/db/client.js';
import {
  assertRegisteredHostnameAuthority,
  assertServedHostnameAuthority,
} from '@/modules/proxy/hostname-authority.js';

/**
 * Who may order a certificate: rights on every requested name (a registered domain that covers it, and every enabled
 * route that serves it). Renewals of existing certificates are not checked again.
 */
export async function assertAcmeOrderAccess(
  db: DrizzleExecutor,
  scopes: readonly string[],
  input: { domains: readonly string[]; folderId?: string | null }
): Promise<void> {
  await assertRegisteredHostnameAuthority(db, scopes, input.domains, {
    family: 'certificates',
    folderId: input.folderId,
  });
  await assertServedHostnameAuthority(db, scopes, input.domains);
}
