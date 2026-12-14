import { getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { domainFolders, domains, proxyHostFolders, proxyHosts, sslCertificateFolders } from '@/db/schema/index.js';
import {
  assertRegisteredHostnameAuthority,
  assertServedHostnameAuthority,
  assertWildcardRouteCoverageAuthority,
  coveringWildcards,
} from './hostname-authority.js';

/** A database answering every select with the rows given for its table. */
function fakeDb(rowsByTable: Record<string, unknown[]>) {
  return {
    select: () => {
      let table = '';
      const chain: any = {
        from(source: any) {
          table = getTableName(source);
          return chain;
        },
        where: () => chain,
        limit: () => chain,
        // biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's awaitable query builder
        then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
          Promise.resolve(rowsByTable[table] ?? []).then(resolve, reject),
      };
      return chain;
    },
  } as never;
}

const wildcardDomain = { id: 'domain-a', domain: '*.corp.example', folderId: 'domain-folder-a' };

describe('registered hostname authority', () => {
  it('refuses a route name covered by a registered wildcard domain the caller cannot see', async () => {
    const db = fakeDb({ [getTableName(domains)]: [wildcardDomain] });
    await expect(
      assertRegisteredHostnameAuthority(db, ['proxy:create'], ['login.corp.example'], {
        family: 'routes',
        folderId: null,
      })
    ).rejects.toMatchObject({ statusCode: 403, details: { name: 'login.corp.example' } });
  });

  it('refuses a name that is a registered domain itself', async () => {
    const db = fakeDb({ [getTableName(domains)]: [{ id: 'domain-b', domain: 'shop.example', folderId: null }] });
    await expect(
      assertRegisteredHostnameAuthority(db, ['ssl:cert:issue'], ['shop.example'], { family: 'certificates' })
    ).rejects.toMatchObject({ statusCode: 403, details: { requiredScope: 'domains:view:domain-b' } });
  });

  it('allows the name with view access on the domain, broadly or for that domain', async () => {
    const db = fakeDb({ [getTableName(domains)]: [wildcardDomain] });
    for (const scopes of [['domains:view'], ['domains:view:domain-a'], ['domains:edit:domain-a']]) {
      await expect(
        assertRegisteredHostnameAuthority(db, scopes, ['login.corp.example'], { family: 'routes' })
      ).resolves.toBeUndefined();
    }
  });

  it('allows the name from a folder in the same app environment as the domain', async () => {
    const same = fakeDb({
      [getTableName(domains)]: [wildcardDomain],
      [getTableName(proxyHostFolders)]: [{ environmentId: 'env-1' }],
      [getTableName(domainFolders)]: [{ environmentId: 'env-1' }],
    });
    await expect(
      assertRegisteredHostnameAuthority(same, ['proxy:create'], ['login.corp.example'], {
        family: 'routes',
        folderId: 'route-folder',
      })
    ).resolves.toBeUndefined();

    const other = fakeDb({
      [getTableName(domains)]: [wildcardDomain],
      [getTableName(sslCertificateFolders)]: [{ environmentId: 'env-1' }],
      [getTableName(domainFolders)]: [{ environmentId: 'env-2' }],
    });
    await expect(
      assertRegisteredHostnameAuthority(other, ['ssl:cert:issue'], ['login.corp.example'], {
        family: 'certificates',
        folderId: 'cert-folder',
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('allows names no registered domain covers', async () => {
    await expect(
      assertRegisteredHostnameAuthority(fakeDb({}), [], ['free.example'], { family: 'domains' })
    ).resolves.toBeUndefined();
  });
});

describe('wildcard route coverage', () => {
  const wildcardRoute = { id: 'route-a', folderId: 'route-folder-a', domainNames: ['*.corp.example'] };

  it('lists the wildcards nginx matches a name with', () => {
    expect(coveringWildcards('login.corp.example')).toEqual(['*.corp.example', '*.example']);
    expect(coveringWildcards('*.app.corp.example')).toEqual(['*.corp.example', '*.example']);
  });

  it("refuses an exact name under another route's wildcard on the same ingress nodes", async () => {
    const db = fakeDb({ [getTableName(proxyHosts)]: [wildcardRoute] });
    await expect(
      assertWildcardRouteCoverageAuthority(db, ['proxy:create'], ['node-1'], ['login.corp.example'], {
        folderId: null,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      details: { name: 'login.corp.example', requiredScope: 'proxy:edit:route-a' },
    });
  });

  it('allows it with edit access on the wildcard route or from the same app environment', async () => {
    const db = fakeDb({ [getTableName(proxyHosts)]: [wildcardRoute] });
    await expect(
      assertWildcardRouteCoverageAuthority(db, ['proxy:edit:route-a'], ['node-1'], ['login.corp.example'], {})
    ).resolves.toBeUndefined();

    const sameEnvironment = fakeDb({
      [getTableName(proxyHosts)]: [wildcardRoute],
      [getTableName(proxyHostFolders)]: [{ environmentId: 'env-1' }],
    });
    await expect(
      assertWildcardRouteCoverageAuthority(sameEnvironment, ['proxy:create'], ['node-1'], ['login.corp.example'], {
        folderId: 'route-folder-b',
      })
    ).resolves.toBeUndefined();
  });
});

describe('served hostname authority', () => {
  it('refuses a certificate for a name another enabled route serves', async () => {
    const db = fakeDb({ [getTableName(proxyHosts)]: [{ id: 'route-b', domainNames: ['app.example'] }] });
    await expect(assertServedHostnameAuthority(db, ['ssl:cert:issue'], ['App.Example'])).rejects.toMatchObject({
      statusCode: 403,
      details: { name: 'app.example', requiredScope: 'proxy:edit:route-b' },
    });
    await expect(
      assertServedHostnameAuthority(db, ['ssl:cert:issue', 'proxy:edit:route-b'], ['app.example'])
    ).resolves.toBeUndefined();
  });
});
