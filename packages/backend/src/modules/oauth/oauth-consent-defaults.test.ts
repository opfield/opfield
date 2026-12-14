import 'reflect-metadata';
import '@/db/schema/index.js';
import { describe, expect, it, vi } from 'vitest';
import type { User } from '@/types.js';
import { OAuthService } from './oauth.service.js';

const PUBLIC_URL = 'https://opfield.example.com';

/** Scopes that create identities, redirect traffic, send events out or manage connectors: never granted silently. */
const HIGH_IMPACT_SCOPES = [
  'nodes:create',
  'proxy:edit',
  'pki:cert:issue',
  'notifications:webhooks:manage',
  'docker:containers:create',
  'docker:containers:edit',
  'integrations:git:manage',
  // Joined the list in v2.14 with the merges.
  'integrations:git:repo:read',
  'docker:containers:manage',
  'pages:edit',
  'proxy:advanced',
  'logs:tokens:manage',
  'integrations:ssh:manage',
  'integrations:cloudflare:manage',
  // Joined in v2.14: diagnostics logs carry error stacks.
  'diagnostics:logs',
];
const EVERYDAY_SCOPES = ['proxy:view', 'pki:cert:view', 'notifications:webhooks:view', 'nodes:details'];

function setup() {
  const requestedScopes = [...EVERYDAY_SCOPES, ...HIGH_IMPACT_SCOPES];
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
  const user = { id: 'user-1', scopes: requestedScopes } as unknown as User;
  return { service, user, inserted };
}

describe('OAuth consent defaults', () => {
  it('lists the high-impact scopes as needing an explicit choice', async () => {
    const { service, user } = setup();
    const request = await service.getConsentRequest('consent-1', user);
    expect(request.manualApprovalScopes).toEqual([...HIGH_IMPACT_SCOPES].sort());
  });

  it('leaves them out of a consent approved without a selection', async () => {
    const { service, user, inserted } = setup();
    await service.approveConsent('consent-1', user);
    const scopes = inserted[0]?.scopes as string[];
    expect(scopes).toEqual(expect.arrayContaining(EVERYDAY_SCOPES));
    for (const scope of HIGH_IMPACT_SCOPES) expect(scopes, scope).not.toContain(scope);
  });

  it('keeps them for authorizations that already hold them (refresh and token checks bound by the user only)', () => {
    const { service, user } = setup();
    expect(service.grantScopes(user, `${PUBLIC_URL}/api`, HIGH_IMPACT_SCOPES)).toEqual(
      expect.arrayContaining(HIGH_IMPACT_SCOPES)
    );
  });

  it('grants them when the user selects them', async () => {
    const { service, user, inserted } = setup();
    await service.approveConsent('consent-1', user, ['proxy:view', 'nodes:create', 'proxy:edit']);
    expect(inserted[0]?.scopes).toEqual(expect.arrayContaining(['nodes:create', 'proxy:edit']));
  });
});
