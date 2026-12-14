import { getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { appEnvironments, domainFolders } from '@/db/schema/index.js';
import { assertCanPreviewDomainDestination } from '@/modules/ingress-groups/ingress-group-operations.js';
import { DomainsService } from './domain.service.js';

const APP_FOLDER = '11111111-1111-4111-8111-111111111111';
const USER_FOLDER = '22222222-2222-4222-8222-222222222222';

/** A database where the domain folder belongs to an app environment that allows only *.team.example (or to no app). */
function fakeDb(appFolder: boolean) {
  return {
    select: () => {
      let table = '';
      const chain: any = {
        from(source: any) {
          table = getTableName(source);
          return chain;
        },
        innerJoin: () => chain,
        where: () => chain,
        limit: () => chain,
        // biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's awaitable query builder
        then: (resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) => {
          let rows: unknown[] = [];
          if (table === getTableName(domainFolders) && appFolder) {
            rows = [{ environmentId: 'env-1' }];
          }
          if (table === getTableName(appEnvironments)) {
            rows = [
              {
                appId: 'app-1',
                appName: 'Shop',
                appPatterns: ['*.team.example'],
                environmentId: 'env-1',
                environmentName: 'production',
                envPatterns: [],
              },
            ];
          }
          return Promise.resolve(rows).then(resolve, reject);
        },
      };
      return chain;
    },
  };
}

const existingRecord = {
  id: 'record-1',
  type: 'A',
  name: 'billing.other.example',
  content: '203.0.113.50',
  ttl: 300,
  proxied: false,
};

function serviceWithPlan(appFolder = true) {
  const service = new DomainsService(fakeDb(appFolder) as never, { log: async () => undefined } as never);
  let planned = 0;
  (service as any).prepareCloudflareDomain = async (input: { domain: string }) => {
    planned += 1;
    return {
      domainName: input.domain,
      nginxNode: { id: 'node-1' },
      ingressGroupId: null,
      placementTargetIps: ['198.51.100.10'],
      targetIps: ['198.51.100.10'],
      ttl: 300,
      proxied: false,
      context: { connector: { id: 'connector-1' }, zone: { remoteId: 'zone-1', name: 'example' } },
      addressRecords: [{ ...existingRecord, name: input.domain }],
      blockingRecords: [],
      currentIps: ['203.0.113.50'],
      desiredIps: ['198.51.100.10'],
      currentMatches: false,
      desiredRecords: [{ type: 'A', name: input.domain, content: '198.51.100.10', ttl: 300, proxied: false }],
    };
  };
  (service as any).getNginxNodeOptions = async () => ({ eligibleNodes: [], unconfiguredNodes: [] });
  return { service, planned: () => planned };
}

describe('domain preview and DNS overwrite in an app environment', () => {
  it('does not preview a name outside the domain allowlist, so its current records stay hidden', async () => {
    const { service, planned } = serviceWithPlan();
    await expect(
      service.previewDomain({
        domain: 'billing.other.example',
        dnsProvider: 'cloudflare',
        nginxNodeId: 'node-1',
        folderId: APP_FOLDER,
      })
    ).rejects.toMatchObject({ statusCode: 422, code: 'APP_DOMAIN_NOT_ALLOWED' });
    expect(planned()).toBe(0);
  });

  it('does not overwrite records of a name outside the domain allowlist', async () => {
    const { service, planned } = serviceWithPlan();
    await expect(
      service.createDomain(
        {
          domain: 'billing.other.example',
          dnsProvider: 'cloudflare',
          nginxNodeId: 'node-1',
          folderId: APP_FOLDER,
          overwriteDns: true,
        },
        'user-1'
      )
    ).rejects.toMatchObject({ statusCode: 422, code: 'APP_DOMAIN_NOT_ALLOWED' });
    expect(planned()).toBe(0);
  });

  it('previews an allowed name with its current records, and every name outside apps as before', async () => {
    const { service } = serviceWithPlan();
    const allowed = await service.previewDomain({
      domain: 'api.team.example',
      dnsProvider: 'cloudflare',
      nginxNodeId: 'node-1',
      folderId: APP_FOLDER,
    });
    expect(allowed).toMatchObject({ canOverwrite: true, currentRecords: [{ content: '203.0.113.50' }] });

    for (const folderId of [USER_FOLDER, undefined]) {
      const outside = await serviceWithPlan(false).service.previewDomain({
        domain: 'billing.other.example',
        dnsProvider: 'cloudflare',
        nginxNodeId: 'node-1',
        folderId,
      });
      expect(outside).toMatchObject({ canOverwrite: true, currentRecords: [{ content: '203.0.113.50' }] });
    }
  });
});

describe('who may preview a new domain', () => {
  it('asks a creator limited to folders for one of its folders', async () => {
    const scopes = [`domains:create:folder/${APP_FOLDER}`];
    await expect(assertCanPreviewDomainDestination(scopes, { nginxNodeId: 'node-1' })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(
      assertCanPreviewDomainDestination(scopes, { nginxNodeId: 'node-1', folderId: USER_FOLDER })
    ).rejects.toMatchObject({ statusCode: 403, details: { requiredScope: `domains:create:folder/${USER_FOLDER}` } });
    await expect(
      assertCanPreviewDomainDestination(scopes, { nginxNodeId: 'node-1', folderId: APP_FOLDER })
    ).resolves.toBeUndefined();
  });

  it('lets broad and node creators preview without a folder, as before', async () => {
    await expect(assertCanPreviewDomainDestination(['domains:create'], {})).resolves.toBeUndefined();
    await expect(
      assertCanPreviewDomainDestination(['domains:create:node/node-1'], { nginxNodeId: 'node-1' })
    ).resolves.toBeUndefined();
  });
});
