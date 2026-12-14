import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';
import * as schema from '@/db/schema/index.js';
import { InferenceTokenService } from '@/modules/inference/inference-token.service.js';
import { TokensService } from '@/modules/tokens/tokens.service.js';
import { revokeUserCredentials } from './credential-revocation.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const audit = { log: async () => undefined } as never;

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL): a security reset of an account revokes its API tokens, OAuth tokens,
 * inference keys and route sign-ins, refuses credentials of the account issued before it, and leaves other accounts
 * and accounts without a reset alone.
 */
describe.skipIf(!url)('account credential revocation on disposable PostgreSQL', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let pool: pg.Pool;
  let db: DrizzleClient;
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  let groupId = '';
  let clientId = '';

  const insertUser = async () =>
    (
      await q(`insert into users (email, name, group_id) values ($1, 'User', $2) returning id`, [
        `user-${randomUUID().slice(0, 8)}@example.test`,
        groupId,
      ])
    ).rows[0].id as string;

  const insertApiToken = async (userId: string, createdAt = new Date()) => {
    const raw = `opf_${randomUUID().replaceAll('-', '')}`;
    const id = (
      await q(
        `insert into api_tokens (user_id, name, token_hash, token_prefix, scopes, created_at)
         values ($1, 'token', $2, $3, '["nodes:list"]', $4) returning id`,
        [userId, sha256(raw), raw.slice(0, 12), createdAt]
      )
    ).rows[0].id as string;
    return { id, raw };
  };

  const insertInferenceToken = async (userId: string, createdAt = new Date()) => {
    const raw = `opfi_${randomUUID().replaceAll('-', '')}`;
    const id = (
      await q(
        `insert into inference_tokens (user_id, name, token_hash, token_prefix, created_at)
         values ($1, 'key', $2, $3, $4) returning id`,
        [userId, sha256(raw), raw.slice(0, 12), createdAt]
      )
    ).rows[0].id as string;
    return { id, raw };
  };

  const insertOauthTokens = async (userId: string) => {
    const refreshId = (
      await q(
        `insert into oauth_refresh_tokens (token_hash, token_prefix, client_id, user_id, scopes, expires_at)
         values ($1, 'opfr_x', $2, $3, '[]', now() + interval '1 day') returning id`,
        [sha256(randomUUID()), clientId, userId]
      )
    ).rows[0].id as string;
    const accessId = (
      await q(
        `insert into oauth_access_tokens (token_hash, token_prefix, client_id, user_id, refresh_token_id, scopes)
         values ($1, 'opfo_x', $2, $3, $4, '[]') returning id`,
        [sha256(randomUUID()), clientId, userId, refreshId]
      )
    ).rows[0].id as string;
    return { refreshId, accessId };
  };

  const insertRouteSession = async (userId: string) =>
    (
      await q(
        `insert into access_sessions (method, subject, expires_at) values ('opfield', $1, now() + interval '1 day')
         returning id`,
        [userId]
      )
    ).rows[0].id as string;

  const revokedAt = async (table: string, id: string) =>
    (await q(`select revoked_at from ${table} where id = $1`, [id])).rows[0]?.revoked_at as Date | null | undefined;

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'credential_revocation');
    pool = database.pool;
    await migrateDatabase(pool);
    db = drizzle(pool, { schema });
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    const suffix = randomUUID().slice(0, 8);
    groupId = (
      await q(`insert into permission_groups (name, scopes) values ($1, '["nodes:list","feat:ai:use"]') returning id`, [
        `members-${suffix}`,
      ])
    ).rows[0].id;
    clientId = `opfc_${suffix}`;
    await q(`insert into oauth_clients (client_id, client_name, redirect_uris) values ($1, 'Client', '[]')`, [
      clientId,
    ]);
  });

  it('keeps existing tokens working for accounts that never had a security reset', async () => {
    const userId = await insertUser();
    const old = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    const apiToken = await insertApiToken(userId, old);
    const inferenceToken = await insertInferenceToken(userId, old);

    expect((await q('select credentials_valid_after from users where id = $1', [userId])).rows[0]).toEqual({
      credentials_valid_after: null,
    });
    expect((await new TokensService(db, audit).validateToken(apiToken.raw))?.tokenId).toBe(apiToken.id);
    expect((await new InferenceTokenService(db, audit).validateToken(inferenceToken.raw))?.tokenId).toBe(
      inferenceToken.id
    );
  });

  it('revokes every token, grant, key and route sign-in of the account and none of another account', async () => {
    const userId = await insertUser();
    const otherId = await insertUser();
    const apiToken = await insertApiToken(userId);
    const inferenceToken = await insertInferenceToken(userId);
    const oauth = await insertOauthTokens(userId);
    const routeSession = await insertRouteSession(userId);
    const otherApiToken = await insertApiToken(otherId);
    const otherOauth = await insertOauthTokens(otherId);
    const otherRouteSession = await insertRouteSession(otherId);

    const revoked = await revokeUserCredentials(db, userId);

    expect(revoked).toEqual({ apiTokens: 1, oauthTokens: 2, inferenceTokens: 1, routeSessions: 1 });
    expect((await q('select id from api_tokens where id = $1', [apiToken.id])).rowCount).toBe(0);
    expect(await revokedAt('inference_tokens', inferenceToken.id)).toBeInstanceOf(Date);
    expect(await revokedAt('oauth_access_tokens', oauth.accessId)).toBeInstanceOf(Date);
    expect(await revokedAt('oauth_refresh_tokens', oauth.refreshId)).toBeInstanceOf(Date);
    expect(await revokedAt('access_sessions', routeSession)).toBeInstanceOf(Date);
    expect(
      (await q('select credentials_valid_after from users where id = $1', [userId])).rows[0].credentials_valid_after
    ).toBeInstanceOf(Date);

    expect((await q('select id from api_tokens where id = $1', [otherApiToken.id])).rowCount).toBe(1);
    expect(await revokedAt('oauth_access_tokens', otherOauth.accessId)).toBeNull();
    expect(await revokedAt('oauth_refresh_tokens', otherOauth.refreshId)).toBeNull();
    expect(await revokedAt('access_sessions', otherRouteSession)).toBeNull();
    expect((await q('select credentials_valid_after from users where id = $1', [otherId])).rows[0]).toEqual({
      credentials_valid_after: null,
    });
  });

  it('refuses tokens issued before the reset and accepts tokens issued after it', async () => {
    const userId = await insertUser();
    const reset = new Date(Date.now() - 60_000);
    await revokeUserCredentials(db, userId, reset);
    const tokens = new TokensService(db, audit);
    const inference = new InferenceTokenService(db, audit);

    // Issued while the reset ran (written before the reset time).
    const lateApiToken = await insertApiToken(userId, new Date(reset.getTime() - 1));
    const lateInferenceToken = await insertInferenceToken(userId, new Date(reset.getTime() - 1));
    expect(await tokens.validateToken(lateApiToken.raw)).toBeNull();
    expect(await inference.validateToken(lateInferenceToken.raw)).toBeNull();

    const newApiToken = await insertApiToken(userId);
    const newInferenceToken = await insertInferenceToken(userId);
    expect((await tokens.validateToken(newApiToken.raw))?.tokenId).toBe(newApiToken.id);
    expect((await inference.validateToken(newInferenceToken.raw))?.tokenId).toBe(newInferenceToken.id);
  });
});
