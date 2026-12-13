import { describe, expect, it } from 'vitest';
import { assertUpstreamHostAllowed } from '@/modules/proxy/route-nginx-context.js';
import { ConfigValidatorService } from '@/services/config-validator.service.js';
import { numericIpv4, parseUpstreamTarget, upstreamHostRefusal } from './upstream-target-policy.js';

describe('upstream target policy', () => {
  it.each([
    '127.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '[::1]',
    '::1',
    '0.0.0.0',
    '::ffff:127.0.0.1',
    'fe80::1',
    '100.100.100.200',
    'fd00:ec2::254',
    '2130706433',
    '127.1',
    '0x7f.1',
    '0177.0.0.1',
    'localhost',
    'app.localhost',
    'unix:/run/nginx-daemon/access.sock',
    'opfield_secure_link_x',
  ])('refuses %s for a route without proxy:unrestricted', (host) => {
    expect(upstreamHostRefusal(host)).not.toBeNull();
  });

  it.each([
    '10.0.0.5',
    '192.168.1.20',
    'app.internal.example.com',
    '2001:db8::1',
    '172.17.0.2',
    '128.0.0.1',
  ])('allows %s', (host) => {
    expect(upstreamHostRefusal(host)).toBeNull();
  });

  it('reads numeric hosts the way the resolver does', () => {
    expect(numericIpv4('2130706433')).toBe('127.0.0.1');
    expect(numericIpv4('127.1')).toBe('127.0.0.1');
    expect(numericIpv4('0x7f.0.0.1')).toBe('127.0.0.1');
    expect(numericIpv4('app.example.com')).toBeNull();
    expect(numericIpv4('256.1.1.1')).toBeNull();
  });

  it('parses pass targets', () => {
    expect(parseUpstreamTarget('http://[::1]:8080/a')).toEqual({
      host: '::1',
      unix: false,
      hasPort: true,
      variableHost: false,
    });
    expect(parseUpstreamTarget('http://unix:/tmp/a.sock:/x')).toMatchObject({ host: '/tmp/a.sock', unix: true });
    expect(parseUpstreamTarget('http://backend')).toMatchObject({ host: 'backend', hasPort: false });
    expect(parseUpstreamTarget('http://$target:80')).toMatchObject({ variableHost: true });
  });

  it.each([
    '127.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '[::1]',
    'unix:/run/a.sock',
  ])('refuses a forward host of %s when it changes', (host) => {
    expect(() => assertUpstreamHostAllowed(host, '10.0.0.5')).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'UPSTREAM_NOT_ALLOWED' })
    );
  });

  it('keeps the forward host a route was saved with', () => {
    expect(() => assertUpstreamHostAllowed('127.0.0.1', '127.0.0.1')).not.toThrow();
    expect(() => assertUpstreamHostAllowed('10.0.0.5', '127.0.0.1')).not.toThrow();
  });
});

describe('upstream targets in configs written without proxy:unrestricted', () => {
  const service = new ConfigValidatorService();
  const route = { id: 'route-1', domainNames: ['app.example.com'] };

  it.each([
    'proxy_pass http://127.64.0.1:9443;',
    'proxy_pass http://127.0.0.1:8080;',
    'proxy_pass http://169.254.169.254:80;',
    'proxy_pass http://[::1]:8080;',
    'proxy_pass http://unix:/run/nginx-daemon/control.sock;',
    'grpc_pass grpc://127.0.0.1:50051;',
    'proxy_pass http://$http_x_target:80;',
    'proxy_pass http://some_upstream;',
  ])('refuses %s', (statement) => {
    expect(service.validate(`location /api/ { ${statement} }`, false, false, route).valid).toBe(false);
    expect(service.validateLocationSnippet(statement).valid).toBe(false);
  });

  it.each([
    'server 127.0.0.1:8080;',
    'server 169.254.169.254:80;',
    'server unix:/run/a.sock;',
    'server [::1]:80;',
  ])('refuses upstream entry %s in a raw config', (entry) => {
    const config = `upstream app { ${entry} }\nserver { listen 80; server_name app.example.com; location / { proxy_pass http://app; } }`;
    expect(service.validate(config, true, false, route).valid).toBe(false);
  });

  it("allows the route's own stored upstream and Secure Link endpoint in a rendered config", () => {
    const rendered = [
      'upstream opfield_secure_link_route_1 { server 127.64.0.7:9443; }',
      'server {',
      '  listen 443 ssl;',
      '  server_name app.example.com;',
      '  location / { proxy_pass http://opfield_secure_link_route_1; }',
      '  location /legacy/ { proxy_pass http://127.0.0.1:8080; }',
      '}',
    ].join('\n');
    expect(
      service.validateRenderedTemplate(rendered, {}, { ...route, ownUpstreams: ['127.64.0.7:9443', '127.0.0.1:8080'] })
        .errors
    ).toEqual([]);
    expect(service.validateRenderedTemplate(rendered, {}, route).valid).toBe(false);
  });
});
