import { getTableName } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { pageWildcardProfiles } from '@/db/schema/index.js';
import { DomainsService } from '@/modules/domains/domain.service.js';
import { IngressGroupService } from './ingress-group.service.js';
import { assertDomainJoinAccess, domainPlacementOptions } from './ingress-group-operations.js';

vi.mock('@/modules/ingress-groups/ingress-group-routing.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireRoutableIngressGroup: vi.fn(async () => ({
    group: { id: 'group-1' },
    memberNodeIds: ['node-1', 'node-2'],
    primaryNodeId: 'node-1',
  })),
}));

const closure = {
  domains: [
    { id: 'domain-1', folderId: null },
    { id: 'domain-2', folderId: 'domain-folder-2' },
  ],
  hosts: [
    { id: 'route-1', folderId: null, isSystem: false },
    { id: 'route-2', folderId: 'route-folder-2', isSystem: false },
  ],
};

function useClosure(value: typeof closure) {
  container.registerInstance(DomainsService, { ingressPlacementClosure: async () => value } as never);
  container.registerInstance(IngressGroupService, { memberNodeIds: async () => ['node-1', 'node-2'] } as never);
}

const FULL = ['domains:edit', 'domains:create', 'proxy:edit', 'proxy:create'];

describe('domain joining an ingress group', () => {
  beforeEach(() => useClosure(closure));

  it('passes with the rights an ingress migration needs on everything that moves', async () => {
    await expect(assertDomainJoinAccess(FULL, 'domain-1', 'group-1')).resolves.toBeUndefined();
  });

  it('refuses when a domain that moves with it is not editable', async () => {
    await expect(
      assertDomainJoinAccess(
        ['domains:edit:domain-1', 'domains:create', 'proxy:edit', 'proxy:create'],
        'domain-1',
        'group-1'
      )
    ).rejects.toMatchObject({ statusCode: 403, details: { requiredScope: 'domains:edit:domain-2' } });
  });

  it('refuses when a route that moves with it is not editable', async () => {
    await expect(
      assertDomainJoinAccess(
        ['domains:edit', 'domains:create', 'proxy:edit:route-1', 'proxy:create'],
        'domain-1',
        'group-1'
      )
    ).rejects.toMatchObject({ statusCode: 403, details: { requiredScope: 'proxy:edit:route-2' } });
  });

  it('refuses when a route cannot be created on every member', async () => {
    await expect(
      assertDomainJoinAccess(
        ['domains:edit', 'domains:create', 'proxy:edit', 'proxy:create:node/node-1'],
        'domain-1',
        'group-1'
      )
    ).rejects.toMatchObject({ statusCode: 403, details: { nodeIds: ['node-2'] } });
  });

  it('refuses a system route without admin:system', async () => {
    useClosure({ ...closure, hosts: [{ id: 'console', folderId: null, isSystem: true }] });
    await expect(assertDomainJoinAccess(FULL, 'domain-1', 'group-1')).rejects.toMatchObject({
      statusCode: 403,
      details: { requiredScope: 'admin:system' },
    });
    await expect(assertDomainJoinAccess([...FULL, 'admin:system'], 'domain-1', 'group-1')).resolves.toBeUndefined();
    expect(domainPlacementOptions(FULL)).toEqual({ allowSystemRoutes: false });
    expect(domainPlacementOptions(['admin:system'])).toEqual({ allowSystemRoutes: true });
  });
});

describe('DomainsService.changeDomainIngressPlacement joining a group', () => {
  function serviceWith(hosts: Array<{ id: string; nodeId: string; isSystem: boolean }>) {
    const db = {
      select: () => {
        const chain: any = {
          from: (source: any) => {
            expect(getTableName(source)).toBe(getTableName(pageWildcardProfiles));
            return chain;
          },
          where: () => chain,
          limit: () => chain,
          // biome-ignore lint/suspicious/noThenProperty: mimics Drizzle's awaitable query builder
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
        };
        return chain;
      },
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    };
    const service = new DomainsService(db as never, { log: vi.fn(async () => undefined) } as never);
    const changeRoutePlacement = vi.fn(async () => undefined);
    Object.assign(service as any, {
      proxyService: { changeRoutePlacement },
      ingressPlacementClosure: async () => ({
        domains: [{ id: 'domain-1', domain: 'app.example.com', ingressGroupId: null, nginxNodeId: 'node-1' }],
        hosts,
      }),
      reconcileIngressGroupDns: async () => ({ settled: true, domains: [] }),
      getDomain: async (id: string) => ({ id }),
    });
    return { service, changeRoutePlacement };
  }

  it('moves no route when a system route would join without admin:system', async () => {
    const { service, changeRoutePlacement } = serviceWith([
      { id: 'route-1', nodeId: 'node-1', isSystem: false },
      { id: 'console', nodeId: 'node-1', isSystem: true },
    ]);
    await expect(
      service.changeDomainIngressPlacement('domain-1', { ingressGroupId: 'group-1' } as never, 'user-1')
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(changeRoutePlacement).not.toHaveBeenCalled();
  });

  it('lets system routes join only for a caller with admin:system', async () => {
    const { service, changeRoutePlacement } = serviceWith([{ id: 'console', nodeId: 'node-1', isSystem: true }]);
    await service.changeDomainIngressPlacement('domain-1', { ingressGroupId: 'group-1' } as never, 'user-1', {
      allowSystemRoutes: true,
    });
    expect(changeRoutePlacement).toHaveBeenCalledWith(
      'console',
      { ingressGroupId: 'group-1', nodeId: null },
      'user-1',
      { skipDomainNodeValidation: true, allowSystemNodeMove: true }
    );

    const regular = serviceWith([{ id: 'route-1', nodeId: 'node-1', isSystem: false }]);
    await regular.service.changeDomainIngressPlacement('domain-1', { ingressGroupId: 'group-1' } as never, 'user-1');
    expect(regular.changeRoutePlacement).toHaveBeenCalledWith(
      'route-1',
      { ingressGroupId: 'group-1', nodeId: null },
      'user-1',
      { skipDomainNodeValidation: true, allowSystemNodeMove: false }
    );
  });
});
