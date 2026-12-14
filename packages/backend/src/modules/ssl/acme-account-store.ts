import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { DrizzleClient } from '@/db/client.js';
import { settings } from '@/db/schema/index.js';
import { createChildLogger } from '@/lib/logger.js';
import type { CryptoService } from '@/services/crypto.service.js';
import type { AcmeAccountRecord, AcmeAccountStore } from './acme.service.js';

const logger = createChildLogger('AcmeAccountStore');

/** Settings row of a directory's ACME account: `acme.account.<sha256 of the directory URL>`. */
export function acmeAccountSettingKey(directoryUrl: string): string {
  return `acme.account.${createHash('sha256').update(directoryUrl).digest('hex')}`;
}

interface StoredAcmeAccount {
  directoryUrl: string;
  /** The account key, encrypted like the other private keys (envelope encryption under the master key). */
  encrypted: string;
  encryptedDek: string;
  dekIv: string;
  accountUrl?: string;
  contactEmail?: string;
}

function isStoredAcmeAccount(value: unknown): value is StoredAcmeAccount {
  const row = value as Partial<StoredAcmeAccount> | null;
  return (
    !!row &&
    typeof row.encrypted === 'string' &&
    typeof row.encryptedDek === 'string' &&
    typeof row.dekIv === 'string' &&
    typeof row.directoryUrl === 'string'
  );
}

/** One ACME account per directory, kept in `settings` with its key encrypted. */
export class DatabaseAcmeAccountStore implements AcmeAccountStore {
  constructor(
    private readonly db: DrizzleClient,
    private readonly cryptoService: CryptoService
  ) {}

  async get(directoryUrl: string): Promise<AcmeAccountRecord | null> {
    const [row] = await this.db
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, acmeAccountSettingKey(directoryUrl)))
      .limit(1);
    if (!row || !isStoredAcmeAccount(row.value)) return null;
    const stored = row.value;
    let accountKeyPem: string;
    try {
      accountKeyPem = this.cryptoService.decryptPrivateKey({
        encryptedPrivateKey: stored.encrypted,
        encryptedDek: stored.encryptedDek,
        dekIv: stored.dekIv,
      });
    } catch (error) {
      // An account that cannot be read is replaced by a new one (create) rather than blocking every order.
      logger.warn('Stored ACME account cannot be decrypted; a new account will be registered', {
        directoryUrl,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    return {
      accountKeyPem,
      ...(stored.accountUrl ? { accountUrl: stored.accountUrl } : {}),
      ...(stored.contactEmail ? { contactEmail: stored.contactEmail } : {}),
    };
  }

  async create(directoryUrl: string, account: AcmeAccountRecord): Promise<AcmeAccountRecord> {
    const encrypted = this.cryptoService.encryptPrivateKey(account.accountKeyPem);
    const value: StoredAcmeAccount = {
      directoryUrl,
      encrypted: encrypted.encryptedPrivateKey,
      encryptedDek: encrypted.encryptedDek,
      dekIv: encrypted.dekIv,
      ...(account.accountUrl ? { accountUrl: account.accountUrl } : {}),
      ...(account.contactEmail ? { contactEmail: account.contactEmail } : {}),
    };
    const key = acmeAccountSettingKey(directoryUrl);
    await this.db.insert(settings).values({ key, value }).onConflictDoNothing({ target: settings.key });
    // Another process may have stored the directory's account first: that one is used.
    const stored = await this.get(directoryUrl);
    if (stored) return stored;
    // The row there cannot be read: it is replaced.
    await this.db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
    return {
      accountKeyPem: account.accountKeyPem,
      ...(account.contactEmail ? { contactEmail: account.contactEmail } : {}),
    };
  }

  async setAccountUrl(directoryUrl: string, accountUrl: string): Promise<void> {
    await this.db
      .update(settings)
      .set({
        value: sql`${settings.value} || jsonb_build_object('accountUrl', ${accountUrl}::text)`,
        updatedAt: new Date(),
      })
      .where(eq(settings.key, acmeAccountSettingKey(directoryUrl)));
  }
}
