/**
 * Event bus channel of an account whose credentials were revoked by a security reset (revokeUserCredentials in
 * credential-revocation.ts). Open event streams and sockets of the account re-check their credential when it fires.
 */
export function credentialsRevokedChannel(userId: string): string {
  return `user.credentials.revoked.${userId}`;
}

export interface CredentialsRevokedEvent {
  userId: string;
  /** When the reset happened (ms since the epoch). */
  at: number;
}

function epochMillis(value: Date | number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const millis = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

/**
 * Whether a credential issued at `issuedAt` predates the account's last security reset (`validAfter`, see
 * `User.credentialsValidAfter`), so it must be refused. An account without a reset refuses nothing.
 */
export function credentialIssuedBeforeEpoch(
  issuedAt: Date | number | string | null | undefined,
  validAfter: Date | number | string | null | undefined
): boolean {
  const after = epochMillis(validAfter);
  if (after === null) return false;
  const issued = epochMillis(issuedAt);
  // A credential without a readable issue time is treated as older than the reset.
  return issued === null || issued < after;
}
