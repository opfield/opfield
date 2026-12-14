import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';
import * as schema from '@/db/schema/index.js';
import { oauthAccessTokens, oauthClients, oauthRefreshTokens, permissionGroups, users } from '@/db/schema/index.js';
import { boundScopes } from '@/lib/permissions.js';
import { canonicalizeScopes } from '@/lib/scopes.js';
import type { AuditService } from '@/modules/audit/audit.service.js';
import { hashSecret, OAuthTokenLifecycle, REAUTHORIZE_GRANT_MESSAGE } from './oauth-token-lifecycle.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;
const USER_ID = '33333333-3333-4333-8333-333333333334';
const MCP = 'https://opfield.example.com/api/mcp';
const CLIENT = 'goc_consent_gated';

const secret = () => `opfo_${randomBytes(8).toString('hex')}`;

/**
 * A grant the v2.14 merge left holding only names whose target needs new consent (nodes:rename → nodes:manage) stays
 * valid without permissions, so the client is told to authorize again instead of seeing a revoked token.
 */
describe.skipIf(!url)('OAuth grants left without permissions by the v2.14 merge, on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let db: DrizzleClient;
  let lifecycle: OAuthTokenLifecycle;

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'oauth_consent_gated');
    db = drizzle(database.pool, { schema }) as unknown as DrizzleClient;
    await migrateDatabase(database.pool);
    const [group] = await db
      .insert(permissionGroups)
      .values({ name: 'consent-gated', scopes: ['mcp:use', 'nodes:manage', 'nodes:details'] })
      .returning({ id: permissionGroups.id });
    await db.insert(users).values({ id: USER_ID, email: 'gated@example.com', name: 'Gated', groupId: group!.id });
    await db.insert(oauthClients).values({ clientId: CLIENT, clientName: 'MCP client', redirectUris: [] });
    lifecycle = new OAuthTokenLifecycle({
      db,
      auditService: { log: vi.fn().mockResolvedValue(undefined) } as unknown as AuditService,
      getApiResourceUrl: () => MCP,
      getMcpResourceUrl: () => MCP,
      getClient: async () => ({ clientId: CLIENT, clientName: 'MCP client', clientUri: null, logoUri: null }),
      isSupportedResource: () => true,
      assertResourceAllowed: () => undefined,
      // As OAuthService.grantScopes: bounded by the owner, current names only.
      grantScopes: (user, _resource, scopes) => canonicalizeScopes(boundScopes(scopes, user.scopes)),
    });
  });

  afterAll(async () => {
    await database?.drop();
  });

  async function accessToken(scopes: string[]): Promise<string> {
    const raw = secret();
    await db.insert(oauthAccessTokens).values({
      tokenHash: hashSecret(raw),
      tokenPrefix: raw.slice(0, 9),
      clientId: CLIENT,
      userId: USER_ID,
      scopes,
      resource: MCP,
    });
    return raw;
  }

  it('keeps a grant holding only names that need new consent valid, without permissions', async () => {
    const result = await lifecycle.validateAccessToken(await accessToken(['nodes:rename', 'nodes:lock']), {
      resource: MCP,
    });
    expect(result).toMatchObject({ scopes: [], needsConsent: true });
  });

  it('changes nothing for a grant that still holds a permission', async () => {
    const result = await lifecycle.validateAccessToken(await accessToken(['nodes:rename', 'nodes:details']), {
      resource: MCP,
    });
    expect(result).toMatchObject({ scopes: ['nodes:details'], needsConsent: false });
  });

  it('still refuses a grant that consenting again would not help', async () => {
    // The owner holds no admin:users, so authorizing again gives nothing either.
    await expect(
      lifecycle.validateAccessToken(await accessToken(['admin:users:folders:manage']), { resource: MCP })
    ).resolves.toBeNull();
    await expect(
      lifecycle.validateAccessToken(await accessToken(['proxy:view']), { resource: MCP })
    ).resolves.toBeNull();
  });

  it('refuses the refresh with the hint to authorize the client again', async () => {
    const raw = `opfr_${randomBytes(8).toString('hex')}`;
    await db.insert(oauthRefreshTokens).values({
      tokenHash: hashSecret(raw),
      tokenPrefix: raw.slice(0, 9),
      clientId: CLIENT,
      userId: USER_ID,
      scopes: ['nodes:firewall:manage'],
      resource: MCP,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await expect(
      lifecycle.exchangeRefreshToken({ grant_type: 'refresh_token', refresh_token: raw, client_id: CLIENT } as never)
    ).rejects.toMatchObject({ code: 'INVALID_GRANT', message: REAUTHORIZE_GRANT_MESSAGE });
  });
});
