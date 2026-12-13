import { describe, expect, it } from 'vitest';
import {
  computeEffectiveUserAccess,
  type GroupScopeRecord,
  requiresSessionMfaReauthentication,
  resolveLiveUser,
} from '@/modules/auth/live-session-user.js';
import type { SessionData, User } from '@/types.js';

function groupMap(...groups: GroupScopeRecord[]) {
  return new Map(groups.map((group) => [group.id, group]));
}

describe('computeEffectiveUserAccess', () => {
  it('keeps group, additional, and effective scopes distinct', () => {
    const access = computeEffectiveUserAccess(
      'operators',
      groupMap(
        { id: 'base', parentId: null, name: 'base', scopes: ['nodes:details:node-1'] },
        { id: 'operators', parentId: 'base', name: 'operators', scopes: ['nodes:logs:node-1'] }
      ),
      ['nodes:console:node-1']
    );

    expect(access.groupScopes).toEqual(['nodes:details:node-1', 'nodes:logs:node-1']);
    expect(access.additionalScopes).toEqual(['nodes:console:node-1']);
    expect(access.scopes).toEqual(['nodes:console:node-1', 'nodes:details:node-1', 'nodes:logs:node-1']);
  });

  it('preserves an additional resource grant even when a broad group scope currently covers it', () => {
    const access = computeEffectiveUserAccess(
      'operators',
      groupMap({ id: 'operators', parentId: null, name: 'operators', scopes: ['nodes:console'] }),
      ['nodes:console:node-1']
    );

    expect(access.additionalScopes).toEqual(['nodes:console:node-1']);
    expect(access.scopes).toEqual(['nodes:console']);
  });
});

describe('resolveLiveUser', () => {
  it('treats a soft-deleted account as blocked with no effective scopes', async () => {
    const user = await resolveLiveUser(
      {
        query: {
          users: {
            findFirst: async () => ({
              id: 'user-1',
              oidcSubject: 'subject',
              email: 'user@example.com',
              name: 'User',
              avatarUrl: null,
              groupId: 'group-1',
              additionalScopes: ['nodes:console'],
              isBlocked: false,
              deletedAt: new Date(),
            }),
          },
          permissionGroups: {
            findMany: async () => [{ id: 'group-1', parentId: null, name: 'viewer', scopes: ['nodes:details'] }],
          },
        },
      } as any,
      'user-1'
    );

    expect(user).toMatchObject({ isBlocked: true, isDeleted: true, scopes: [] });
  });
});

describe('requiresSessionMfaReauthentication for OIDC sessions', () => {
  const oidcUser = { id: 'user-1', authMethod: 'oidc', require2fa: true } as User;
  const session = (overrides: Partial<SessionData> = {}): SessionData => ({
    userId: 'user-1',
    authMethod: 'oidc',
    createdAt: 0,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  });

  it('ends a session whose sign-in proved no second factor once its group requires one and the grace is over', () => {
    expect(requiresSessionMfaReauthentication(oidcUser, session({ oidcSecondFactorUnproven: true }))).toBe(true);
    expect(
      requiresSessionMfaReauthentication(
        oidcUser,
        session({ oidcSecondFactorUnproven: true, mfaGraceExpiresAt: Date.now() - 1 })
      )
    ).toBe(true);
  });

  it('keeps it during the grace period and when the group requires no second factor', () => {
    expect(
      requiresSessionMfaReauthentication(
        oidcUser,
        session({ oidcSecondFactorUnproven: true, mfaGraceExpiresAt: Date.now() + 60_000 })
      )
    ).toBe(false);
    expect(
      requiresSessionMfaReauthentication(
        { ...oidcUser, require2fa: false },
        session({ oidcSecondFactorUnproven: true })
      )
    ).toBe(false);
  });

  it('keeps a session whose ID token proved a second factor', () => {
    expect(requiresSessionMfaReauthentication(oidcUser, session({ mfaSatisfiedAt: Date.now() }))).toBe(false);
  });

  it('keeps sessions of earlier releases and of a trusted provider (no marker)', () => {
    expect(requiresSessionMfaReauthentication(oidcUser, session())).toBe(false);
  });
});
