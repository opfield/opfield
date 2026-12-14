import { describe, expect, it, vi } from 'vitest';
import { NGINX_OPFIELD_NAMES_CAPABILITY } from './nginx-node-names.js';
import { ProxyService } from './proxy.service.js';
import {
  assertBoundedRewriteSources,
  MAX_REWRITE_REPEATS,
  reportUnboundedRewriteSources,
  rewriteSourceProblem,
} from './rewrite-source-check.js';

const HOST_ID = '11111111-1111-4111-8111-111111111111';

describe('rewrite source check', () => {
  it('accepts literal prefixes, captures, alternatives and optional groups', () => {
    for (const source of [
      '^/old/(.*)$',
      '^/old-shop/(.*)$',
      '^/(en|de|fr)/(.*)$',
      '^/blog/([0-9]+)/?$',
      '\\.php$',
      '^/a/(.*)/b/(.*)$',
      '^/(?:docs|guide)(/.*)?$',
      '^/(?<lang>[a-z]+)/page$',
      '(?i)^/Download/(.+)$',
      '^/files/[^/]+/[^/]+\\.(?:png|jpe?g)$',
      '^/v{2}/x$',
    ]) {
      expect(rewriteSourceProblem(source), source).toBeNull();
    }
  });

  it('refuses sources whose matching time can grow exponentially or steeply with the URI', () => {
    for (const [source, problem] of [
      ['^(a+)+$', 'repeats a part that repeats or is optional itself'],
      ['^/(\\w+\\s?)*$', 'repeats a part that repeats or is optional itself'],
      ['^/(x/?)+$', 'repeats a part that repeats or is optional itself'],
      ['^(a|aa)+$', 'repeats a group of alternatives'],
      ['^/(.*)/\\1$', 'uses a backreference'],
      ['^/(?<n>a)\\k<n>$', 'uses a backreference'],
      ['^(?R)?$', 'uses a backreference or recursion'],
      ['(*LIMIT_MATCH=1)^/x', 'uses a PCRE control verb'],
      ['^(?(1)a|b)$', 'uses a conditional group'],
      ['^/(a', 'has an unmatched parenthesis'],
      ['^/[a-z', 'has an unterminated character class'],
      [`^${'.*'.repeat(MAX_REWRITE_REPEATS + 1)}$`, `repeats more than ${MAX_REWRITE_REPEATS} parts`],
    ] as const) {
      expect(rewriteSourceProblem(source), source).toBe(problem);
    }
  });

  it('refuses a new source on save and keeps the ones a route already has', () => {
    expect(() => assertBoundedRewriteSources([{ source: '^(a+)+$' }])).toThrow(
      expect.objectContaining({ code: 'INVALID_REWRITE_SOURCE', statusCode: 400 })
    );
    expect(() => assertBoundedRewriteSources([{ source: '^(a+)+$' }], [{ source: '^(a+)+$' }])).not.toThrow();
    expect(() => assertBoundedRewriteSources(undefined)).not.toThrow();
  });

  it('only reports a stored source it would refuse', () => {
    expect(() => reportUnboundedRewriteSources(HOST_ID, [{ source: '^(a+)+$' }, { source: '^/ok$' }])).not.toThrow();
  });
});

/** A route update over fakes, as the Route dialog sends it. */
function updateHarness(existing: Record<string, unknown>) {
  const update = vi.fn(() => ({
    set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([existing]) })) })),
  }));
  const db = {
    query: {
      proxyHosts: { findFirst: vi.fn().mockResolvedValue(existing) },
      nodes: {
        findFirst: vi.fn().mockResolvedValue({ capabilities: { capabilities: [NGINX_OPFIELD_NAMES_CAPABILITY] } }),
      },
    },
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })) })),
    update,
  } as any;
  const service = new ProxyService(
    db,
    { renderForHost: vi.fn().mockResolvedValue('rendered config') } as any,
    { log: vi.fn().mockResolvedValue(undefined) } as any,
    { validateAdvancedConfig: vi.fn().mockReturnValue({ valid: true, errors: [] }) } as any,
    {
      resolveNodeId: vi.fn().mockResolvedValue('nginx-node'),
      applyConfig: vi.fn().mockResolvedValue({ success: true }),
    } as any,
    {} as any
  );
  return { service, update };
}

describe('rewrite sources of a route update', () => {
  const stored = {
    id: HOST_ID,
    type: 'proxy',
    domainNames: ['example.com'],
    slug: 'example-com',
    enabled: true,
    isSystem: false,
    nodeId: 'nginx-node',
    ingressGroupId: null,
    upstreamKind: 'manual',
    forwardHost: '192.0.2.10',
    forwardPort: 8080,
    forwardScheme: 'http',
    sslEnabled: false,
    sslForced: false,
    customHeaders: [],
    customRewrites: [{ source: '^(a+)+$', destination: '/a', type: 'temporary' }],
    rawConfig: null,
    rawConfigEnabled: false,
    accessListId: null,
    templateVariables: {},
    healthCheckEnabled: false,
    relaySpreadMode: 'inherit',
  };

  it('refuses a new source before anything is written', async () => {
    const { service, update } = updateHarness(stored);
    await expect(
      service.updateProxyHost(
        HOST_ID,
        { customRewrites: [{ source: '^(b|bb)+$', destination: '/b', type: 'temporary' }] } as any,
        'user-id'
      )
    ).rejects.toMatchObject({ code: 'INVALID_REWRITE_SOURCE' });
    expect(update).not.toHaveBeenCalled();
  });

  it('saves the route with a source it already had', async () => {
    const { service, update } = updateHarness(stored);
    await service
      .updateProxyHost(HOST_ID, { customRewrites: stored.customRewrites, forwardPort: 8081 } as any, 'user-id')
      .catch((error: { code?: string }) => {
        // Anything later in the update the fakes do not cover is not this check.
        expect(error.code).not.toBe('INVALID_REWRITE_SOURCE');
      });
    expect(update).toHaveBeenCalled();
  });
});
