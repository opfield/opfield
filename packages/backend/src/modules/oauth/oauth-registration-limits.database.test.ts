import 'reflect-metadata';
import { eq, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';
import * as schema from '@/db/schema/index.js';
import { oauthClients } from '@/db/schema/index.js';
import {
  MAX_OAUTH_REDIRECT_URI_LENGTH,
  MAX_OAUTH_REDIRECT_URIS,
  OAuthClientRegistrationSchema,
} from './oauth.schemas.js';
import { OAuthService } from './oauth.service.js';
import { MAX_UNGRANTED_OAUTH_CLIENTS, OAUTH_REGISTRATIONS_PER_ADDRESS_PER_DAY } from './oauth-registration-limits.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

/** The largest registration the schema accepts, with loopback callbacks. */
function maximalRegistration(index: number) {
  const redirectUris = Array.from({ length: MAX_OAUTH_REDIRECT_URIS }, (_, uri) => {
    const prefix = `http://127.0.0.1:${40000 + uri}/`;
    return `${prefix}${String(index).padStart(6, '0')}${'a'.repeat(MAX_OAUTH_REDIRECT_URI_LENGTH - prefix.length - 6)}`;
  });
  return OAuthClientRegistrationSchema.parse({
    redirect_uris: redirectUris,
    client_name: 'c'.repeat(255),
    client_uri: `https://client.example.com/${'u'.repeat(990)}`,
    logo_uri: `https://client.example.com/${'l'.repeat(990)}`,
    scope: 's'.repeat(16 * 1024),
    contacts: Array.from({ length: 5 }, () => `${'x'.repeat(300)}@example.com`.slice(0, 320)),
  });
}

describe.skipIf(!url)('anonymous OAuth client registration, on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let db: DrizzleClient;

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'oauth_registration_limits');
    db = drizzle(database.pool, { schema }) as unknown as DrizzleClient;
    await migrateDatabase(database.pool);
    await db.insert(oauthClients).values({
      clientId: 'goc_granted',
      clientName: 'Granted',
      redirectUris: ['http://127.0.0.1:1/callback'],
      lastGrantAt: new Date(),
      createdAt: new Date('2020-01-01T00:00:00Z'),
    });
  }, 60_000);

  afterAll(async () => {
    await database?.drop();
  });

  it('keeps 1000 maximal registrations within the bound, with one audit entry per address', async () => {
    const counters = new Map<string, number>();
    const cache = {
      incr: async (key: string) => {
        counters.set(key, (counters.get(key) ?? 0) + 1);
        return counters.get(key)!;
      },
      expire: async () => undefined,
      setIfAbsent: async (key: string) => {
        if (counters.has(key)) return false;
        counters.set(key, 1);
        return true;
      },
    };
    const auditLog = vi.fn().mockResolvedValue(true);
    const service = new OAuthService(
      db,
      cache as never,
      { log: auditLog } as never,
      {
        getOAuthExtendedCallbackCompatibility: async () => false,
      } as never
    );

    const addresses = 1000 / OAUTH_REGISTRATIONS_PER_ADDRESS_PER_DAY;
    for (let index = 0; index < 1000; index += 1) {
      await service.registerClient(maximalRegistration(index), { clientIp: `198.51.100.${index % addresses}` });
    }

    const [ungranted] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(oauthClients)
      .where(isNull(oauthClients.lastGrantAt));
    expect(ungranted!.count).toBe(MAX_UNGRANTED_OAUTH_CLIENTS);
    const [{ bytes }] = (
      await db.execute(sql`SELECT coalesce(sum(pg_column_size(t.*)), 0)::bigint AS bytes FROM oauth_clients t`)
    ).rows as Array<{ bytes: string }>;
    // Each stored client is bounded (no copy of the request): a few KiB, not the 16 KiB scope or the contacts.
    expect(Number(bytes)).toBeLessThan(MAX_UNGRANTED_OAUTH_CLIENTS * 8 * 1024);
    expect(await db.query.oauthClients.findFirst({ where: eq(oauthClients.clientId, 'goc_granted') })).toBeDefined();
    expect(auditLog).toHaveBeenCalledTimes(addresses);
  }, 120_000);
});
