// The schema barrel first: loading the template service alone enters the schema import cycle mid-way.
import '@/db/schema/index.js';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { ConfigValidatorService } from '@/services/config-validator.service.js';
import type { ProxyHostConfig } from '@/services/nginx-config-generator.service.js';
import { NginxTemplateService } from './nginx-template.service.js';
import { renderNginxTemplateNow } from './nginx-template-engine.js';
import { NGINX_TEMPLATE_RENDER_TIME_LIMIT_MS, renderNginxTemplate } from './nginx-template-renderer.js';

const ROUTE = '11111111-1111-4111-8111-111111111111';
const LIST = '22222222-2222-4222-8222-222222222222';

const host: ProxyHostConfig = {
  id: ROUTE,
  type: 'proxy',
  domainNames: ['example.com', 'www.example.com'],
  enabled: true,
  forwardHost: 'app.internal',
  forwardPort: 8080,
  forwardScheme: 'http',
  sslEnabled: true,
  sslForced: true,
  http2Support: true,
  websocketSupport: true,
  redirectUrl: null,
  redirectStatusCode: 301,
  customHeaders: [{ name: 'X-Team', value: 'payments' }],
  cacheEnabled: true,
  cacheOptions: { maxAge: 600 },
  rateLimitEnabled: true,
  rateLimitMode: 'custom',
  rateLimitOptions: { requestsPerSecond: 50, burst: 100, connectionsPerIp: 20 },
  customRewrites: [{ source: '^/old/(.*)$', destination: '/new/$1', type: 'permanent' }],
  advancedConfig: 'add_header X-Upstream "{{forwardHost}}";',
  templateVariables: {},
  accessList: {
    id: LIST,
    authRequest: true,
    signInPage: true,
    signInMethods: ['opfield', 'basic'],
    hasUsers: true,
    skipIpRanges: ['10.0.40.0/24'],
    includeRules: [{ selector: 'email_domain', values: ['example.com'] }],
    requireRules: [],
    excludeRules: [{ selector: 'ip', values: ['198.51.100.0/24'] }],
  },
  sslCertPath: `/etc/nginx/certs/${ROUTE}.crt`,
  sslKeyPath: `/etc/nginx/certs/${ROUTE}.key`,
  sslChainPath: null,
  additionalRoutes: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      path: '/api',
      targetKind: 'manual',
      forwardScheme: 'http',
      forwardHost: 'api.internal',
      forwardPort: 9000,
      advancedConfig: 'proxy_set_header X-Api "1";',
      stripPrefix: true,
      websocketSupport: false,
      requestBuffering: true,
      responseBuffering: false,
      connectTimeoutSeconds: 5,
      readTimeoutSeconds: 60,
      sendTimeoutSeconds: 60,
    },
  ],
};

function service() {
  return new NginxTemplateService(
    { query: { nginxTemplates: { findFirst: async () => undefined } } } as never,
    {} as never,
    new ConfigValidatorService()
  );
}

describe('nginx templates in the template worker', () => {
  it('renders the built-in templates exactly as a render on this thread does', async () => {
    const svc = service();
    const context = {
      ...(svc as unknown as { buildBaseContext(h: ProxyHostConfig): Record<string, unknown> }).buildBaseContext(host),
      advancedConfig: 'add_header X-Upstream "app.internal";',
    };
    for (const type of ['proxy', 'redirect', '404']) {
      const content = await svc.getBuiltinTemplateContent(type);
      const here = renderNginxTemplateNow(content, context);
      expect(here.ok).toBe(true);
      await expect(renderNginxTemplate(content, context)).resolves.toBe(here.ok ? here.rendered : '');
    }
    const rendered = await svc.renderForHost(host, null);
    expect(rendered).toContain('server_name example.com www.example.com;');
    expect(rendered).toContain('location ^~ /api/ {');
    expect(rendered).toContain('add_header X-Upstream "app.internal";');
  });

  it('keeps the errors a render raised: helper refusals as the same API error, others with their message', async () => {
    const broken = '{{#if}}';
    const here = renderNginxTemplateNow(broken, {});
    expect(here.ok).toBe(false);
    await expect(renderNginxTemplate(broken, {})).rejects.toMatchObject({
      message: here.ok ? '' : here.error.message,
    });

    const routes = [{ ...host.additionalRoutes![0]!, advancedConfig: 'proxy_set_header X-Api "1"' }];
    await expect(
      renderNginxTemplate('{{renderAdditionalRoutes additionalRoutes id accessList}}', {
        additionalRoutes: routes,
        id: ROUTE,
        accessList: null,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_ADDITIONAL_ROUTE_CONFIG' });

    await expect(service().previewWithSampleData('{{> missing}}')).rejects.toThrow(
      'The partial missing could not be found'
    );
  });

  it('stops a template that does not finish within its budget, without holding the event loop', async () => {
    const runaway = `${'{{#each @root.names}}'.repeat(12)}x${'{{/each}}'.repeat(12)}`;
    const names = Array.from({ length: 10 }, (_, index) => `n${index}`);
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    const started = performance.now();
    const outcome = renderNginxTemplate(runaway, { names }).then(
      () => null,
      (error: unknown) => error
    );
    // A route render asked for meanwhile waits its turn and still renders.
    const next = renderNginxTemplate('server_name {{#each names}}{{this}} {{/each}};', { names: ['a.example'] });
    const error = await outcome;
    clearInterval(timer);
    expect(error).toMatchObject({ statusCode: 400, code: 'TEMPLATE_RENDER_LIMIT' });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(NGINX_TEMPLATE_RENDER_TIME_LIMIT_MS + 5_000);
    // The loop kept running its timers while the worker spun: on this thread the render would have held them all.
    expect(ticks).toBeGreaterThan(Math.min(elapsed, NGINX_TEMPLATE_RENDER_TIME_LIMIT_MS) / 10 / 4);
    await expect(next).resolves.toBe('server_name a.example ;');
  });
});
