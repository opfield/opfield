import 'reflect-metadata';
import '@/db/schema/index.js';
import { describe, expect, it, vi } from 'vitest';
import { hostingResources, integrationConnectors, proxyHosts } from '@/db/schema/index.js';
import { expandFolderScopes } from '@/lib/folder-scopes.js';
import type { User } from '@/types.js';
import { OAuthService } from './oauth.service.js';

// The real resolution of folder, node and account grants; one test replaces it for a folder tree.
vi.mock('@/lib/folder-scopes.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/folder-scopes.js')>();
  return { ...original, expandFolderScopes: vi.fn(original.expandFolderScopes) };
});
const expand = vi.mocked(expandFolderScopes);

const PUBLIC_URL = 'https://opfield.example.com';
const ROUTE = '0b6f4f1e-6a55-4a3c-9a43-2f3d1c0e8a11';
const FOLDER = '5d1c3a2b-8f7e-4c6d-9b0a-1e2f3a4b5c6d';
const SUBFOLDER = '7e2d4b3c-9a8f-4d7e-8c1b-2f3a4b5c6d7e';
const NODE = '3a9c1e5f-2b4d-4e6a-8c0b-9d1e2f3a4b5c';
const ROUTE_ON_NODE = '4b0d2f6a-3c5e-4f7b-9d1c-0e2f3a4b5c6d';
const ACCOUNT = '6c1e3a7b-4d6f-4a8c-8e2d-1f3a4b5c6d7e';
const VM_IN_ACCOUNT = '8d2f4b8c-5e7a-4b9d-9f3e-2a4b5c6d7e8f';
const VM_ELSEWHERE = '9e3a5c9d-6f8b-4cae-8a4f-3b5c6d7e8f9a';

/** What the node and account lookups find: one route on NODE, one VM in ACCOUNT and one in another account. */
function rowsOf(table: unknown) {
  if (table === proxyHosts) return [{ id: ROUTE_ON_NODE }];
  if (table === integrationConnectors) {
    return [
      { id: ACCOUNT, provider: 'proxmox' },
      { id: 'other-account', provider: 'proxmox' },
    ];
  }
  if (table === hostingResources) {
    return [
      { id: VM_IN_ACCOUNT, connectorId: ACCOUNT },
      { id: VM_ELSEWHERE, connectorId: 'other-account' },
    ];
  }
  return [];
}

/** A consent request: what the client asked for, decided by an account holding `userScopes`. */
function setup(requestedScopes: string[], userScopes: string[]) {
  const pending = {
    id: 'consent-1',
    userId: 'user-1',
    clientId: 'client-1',
    clientName: 'Client',
    clientUri: null,
    logoUri: null,
    redirectUri: 'http://127.0.0.1:8123/callback',
    redirectUriIsExternal: false,
    state: 'state-1',
    requestedScopes,
    grantableScopes: requestedScopes,
    unavailableScopes: [],
    manualApprovalScopes: [],
    codeChallenge: 'challenge',
    resource: `${PUBLIC_URL}/api`,
    expiresAt: Date.now() + 60_000,
  };
  const inserted: Array<Record<string, unknown>> = [];
  const db = {
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserted.push(values);
        return { returning: async () => [{ id: 'code-1' }] };
      },
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({ from: (table: unknown) => ({ where: async () => rowsOf(table) }) }),
  };
  const cache = {
    get: vi.fn(async () => structuredClone(pending)),
    take: vi.fn(async () => structuredClone(pending)),
  };
  const service = new OAuthService(
    db as never,
    cache as never,
    { log: vi.fn(async () => undefined) } as never,
    { getOAuthExtendedCallbackCompatibility: async () => false } as never,
    { getCachedPublicUrl: () => PUBLIC_URL } as never
  );
  const user = { id: 'user-1', scopes: userScopes } as unknown as User;
  const approve = (scopes: string[]) => service.approveConsent('consent-1', user, scopes);
  return { service, user, inserted, approve, take: cache.take };
}

describe('OAuth consent bounds', () => {
  it('approves a selection narrowed to a resource or a folder of a requested scope', async () => {
    const { approve, inserted } = setup(['proxy:view', 'nodes:details'], ['proxy:view', 'nodes:details']);
    await approve([`proxy:view:${ROUTE}`, `proxy:view:folder/${FOLDER}`]);
    expect(inserted[0]?.scopes).toEqual(expect.arrayContaining([`proxy:view:${ROUTE}`, `proxy:view:folder/${FOLDER}`]));
    expect(inserted[0]?.scopes).not.toContain('proxy:view');
    expect(inserted[0]?.scopes).not.toContain('nodes:details');
  });

  it('refuses a scope the account holds but the client did not request', async () => {
    const { approve, inserted, take } = setup(['proxy:view'], ['proxy:view', 'databases:view']);
    await expect(approve(['proxy:view', 'databases:view'])).rejects.toMatchObject({
      statusCode: 403,
      code: 'SCOPE_NOT_ALLOWED',
    });
    expect(inserted).toHaveLength(0);
    // A refused selection leaves the request open for another decision.
    expect(take).not.toHaveBeenCalled();
  });

  it('refuses a requested scope the account does not hold', async () => {
    const { service, user, approve, inserted } = setup(['proxy:view', 'pki:cert:view'], ['proxy:view']);
    const request = await service.getConsentRequest('consent-1', user);
    expect(request.grantableScopes).toEqual(['proxy:view']);
    expect(request.unavailableScopes).toEqual(['pki:cert:view']);
    await expect(approve(['proxy:view', 'pki:cert:view'])).rejects.toMatchObject({ statusCode: 403 });
    expect(inserted).toHaveLength(0);
  });

  it('refuses a broad scope when the client requested it for one resource', async () => {
    const { approve, inserted } = setup([`proxy:view:${ROUTE}`], ['proxy:view']);
    await expect(approve(['proxy:view'])).rejects.toMatchObject({ statusCode: 403 });
    await expect(approve([`proxy:view:${ROUTE.replace('0b6f', '1c7a')}`])).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(inserted).toHaveLength(0);
  });

  it('refuses a resource the account holds the scope for only elsewhere', async () => {
    const { approve, inserted } = setup(['proxy:view'], [`proxy:view:${ROUTE}`]);
    await expect(approve(['proxy:view'])).rejects.toMatchObject({ statusCode: 403 });
    await approve([`proxy:view:${ROUTE}`]);
    expect(inserted[0]?.scopes).toEqual([`proxy:view:${ROUTE}`]);
  });

  it('approves a subfolder of a requested folder, resolving the folder grant as the account would', async () => {
    expand.mockImplementationOnce(async (_db, scopes) => [...scopes, `proxy:view:folder/${SUBFOLDER}`]);
    const { approve, inserted } = setup([`proxy:view:folder/${FOLDER}`], [`proxy:view:folder/${FOLDER}`]);
    await approve([`proxy:view:folder/${SUBFOLDER}`]);
    expect(expand).toHaveBeenCalledWith(expect.anything(), [`proxy:view:folder/${FOLDER}`]);
    expect(inserted[0]?.scopes).toEqual([`proxy:view:folder/${SUBFOLDER}`]);
  });

  it('approves a resource on a requested node or in a requested hosting account, with no folder grant', async () => {
    const requested = [
      `proxy:view:node/${NODE}`,
      `docker:containers:view:node/${NODE}`,
      `hosting:resources:view:account/${ACCOUNT}`,
    ];
    const { approve, inserted } = setup(requested, requested);
    await approve([
      `proxy:view:${ROUTE_ON_NODE}`,
      `docker:containers:view:${NODE}/web`,
      `hosting:resources:view:${VM_IN_ACCOUNT}`,
    ]);
    expect(inserted[0]?.scopes).toEqual(
      expect.arrayContaining([
        `proxy:view:${ROUTE_ON_NODE}`,
        `docker:containers:view:${NODE}/web`,
        `hosting:resources:view:${VM_IN_ACCOUNT}`,
      ])
    );
  });

  it('refuses beyond a requested node or hosting account', async () => {
    const requested = [`proxy:view:node/${NODE}`, `hosting:resources:view:account/${ACCOUNT}`];
    const { approve, inserted } = setup(requested, requested);
    for (const wider of [
      'proxy:view',
      `proxy:view:${ROUTE}`,
      `docker:containers:view:${NODE}/web`,
      'hosting:resources:view',
      `hosting:resources:view:${VM_ELSEWHERE}`,
    ]) {
      await expect(approve([wider]), wider).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(inserted).toHaveLength(0);
  });

  it('narrows a broad request to the node the account holds the scope on, never beyond it', async () => {
    const { approve, inserted } = setup(['proxy:view'], [`proxy:view:node/${NODE}`]);
    await expect(approve(['proxy:view'])).rejects.toMatchObject({ statusCode: 403 });
    await expect(approve([`proxy:view:${ROUTE}`])).rejects.toMatchObject({ statusCode: 403 });
    await approve([`proxy:view:${ROUTE_ON_NODE}`]);
    expect(inserted[0]?.scopes).toEqual([`proxy:view:${ROUTE_ON_NODE}`]);
  });

  it('keeps high-risk scopes out unless selected, and grants a selected one only within the request', async () => {
    const requested = ['proxy:view', 'proxy:edit'];
    const first = setup(requested, requested);
    const request = await first.service.getConsentRequest('consent-1', first.user);
    expect(request.manualApprovalScopes).toEqual(['proxy:edit']);
    await first.service.approveConsent('consent-1', first.user);
    expect(first.inserted[0]?.scopes).toEqual(['proxy:view']);

    const narrowed = setup(requested, requested);
    await narrowed.approve(['proxy:view', `proxy:edit:${ROUTE}`]);
    expect(narrowed.inserted[0]?.scopes).toEqual(expect.arrayContaining(['proxy:view', `proxy:edit:${ROUTE}`]));

    const unrequested = setup(['proxy:view'], requested);
    await expect(unrequested.approve(['proxy:view', 'proxy:edit'])).rejects.toMatchObject({ statusCode: 403 });
    expect(unrequested.inserted).toHaveLength(0);
  });
});
