import { describe, expect, it } from 'vitest';
import { ConfigValidatorService } from './config-validator.service.js';

const service = new ConfigValidatorService();
const route = { id: 'route-1', domainNames: ['app.example.com'] };

/** Statements a config written without proxy:unrestricted may not contain, and where they are written. */
const RESTRICTED: ReadonlyArray<[string, string, 'server' | 'location']> = [
  ['client_body_temp_path', 'client_body_temp_path /etc/cron.d;', 'server'],
  ['proxy_temp_path', 'proxy_temp_path /etc/cron.d 1;', 'location'],
  ['fastcgi_temp_path', 'fastcgi_temp_path /root;', 'location'],
  ['proxy_cache_path', 'proxy_cache_path /etc/cron.d keys_zone=x:1m;', 'server'],
  ['fastcgi_cache_path', 'fastcgi_cache_path /etc keys_zone=y:1m;', 'server'],
  ['proxy_store', 'proxy_store on;', 'location'],
  ['proxy_store_access', 'proxy_store_access user:rw all:rw;', 'location'],
  ['dav_methods', 'dav_methods PUT DELETE;', 'location'],
  ['dav_access', 'dav_access all:rw;', 'location'],
  ['create_full_put_path', 'create_full_put_path on;', 'location'],
  ['client_body_in_file_only', 'client_body_in_file_only on;', 'location'],
  ['js_import', 'js_import /tmp/main.js;', 'server'],
  ['js_content', 'js_content main.handler;', 'location'],
  ['mirror', 'mirror /copy;', 'location'],
  ['resolver', 'resolver 127.0.0.1;', 'server'],
  ['root', 'root /;', 'location'],
  ['alias', 'alias /etc/;', 'location'],
  ['listen', 'listen 8080;', 'server'],
  ['server_name', 'server_name other.example.net;', 'server'],
];

function placed(statement: string, placement: 'server' | 'location'): string {
  return placement === 'server' ? statement : `location /files/ {\n  ${statement}\n}`;
}

function rawConfig(statement: string, placement: 'server' | 'location', serverName = 'app.example.com'): string {
  return `server {\n  listen 443 ssl;\n  server_name ${serverName};\n  ${placed(statement, placement)}\n}`;
}

function refusal(errors: readonly string[], directive: string): void {
  expect(errors.length).toBeGreaterThan(0);
  expect(errors.join('\n')).toContain(`"${directive}"`);
}

describe('directive allow-list without proxy:unrestricted', () => {
  it.each(RESTRICTED)('refuses %s in an advanced config', (directive, statement, placement) => {
    refusal(service.validate(placed(statement, placement), false, false, route).errors, directive);
  });

  it.each(RESTRICTED)('refuses %s in an Additional Route advanced config', (directive, statement) => {
    refusal(service.validateLocationSnippet(statement).errors, directive);
  });

  it.each(RESTRICTED)('refuses %s in a raw config', (directive, statement, placement) => {
    refusal(service.validate(rawConfig(statement, placement), true, false, route).errors, directive);
  });

  it.each(RESTRICTED)('refuses %s in template content', (directive, statement, placement) => {
    refusal(service.validateTemplate(rawConfig(statement, placement, '{{domain}}')).errors, directive);
  });

  it.each(RESTRICTED)('refuses %s in a rendered template', (directive, statement, placement) => {
    refusal(service.validateRenderedTemplate(rawConfig(statement, placement), {}, route).errors, directive);
  });

  it.each(RESTRICTED)('refuses %s in nginx.conf', (directive, statement, placement) => {
    const content = `events {}\nhttp {\n  server {\n    listen 80;\n    server_name _;\n    ${placed(statement, placement)}\n  }\n}`;
    refusal(service.validateGlobalConfig(content).errors, directive);
  });

  it.each(RESTRICTED)('accepts %s with proxy:unrestricted', (_directive, statement, placement) => {
    expect(service.validate(rawConfig(statement, placement), true, true, route)).toEqual({ valid: true, errors: [] });
    expect(service.validateLocationSnippet(statement, true)).toEqual({ valid: true, errors: [] });
  });

  it('accepts the raw config of a route that proxies to its upstream', () => {
    const config = rawConfig(
      'location / {\n    proxy_pass http://10.0.0.5:8080;\n    proxy_set_header Host $host;\n  }',
      'server'
    );
    expect(service.validate(config, true, false, route)).toEqual({ valid: true, errors: [] });
  });

  it("accepts the route's own cache in a raw config", () => {
    const config = [
      'proxy_cache_path /tmp/nginx-cache-route-1 levels=1:2 keys_zone=cache_route-1:10m max_size=100m inactive=60s;',
      rawConfig('location / {\n    proxy_cache cache_route-1;\n    proxy_pass http://10.0.0.5:8080;\n  }', 'server'),
    ].join('\n');
    expect(service.validate(config, true, false, route)).toEqual({ valid: true, errors: [] });
  });

  it("accepts Opfield's own nginx.conf", () => {
    const content = [
      'worker_processes auto;',
      'worker_rlimit_nofile 65535;',
      'pid /run/nginx.pid;',
      'events {',
      '    worker_connections 8192;',
      '}',
      'http {',
      '    server_tokens off;',
      '    sendfile on;',
      '    server_names_hash_bucket_size 128;',
      '    client_max_body_size 50m;',
      '    include /etc/nginx/mime.types;',
      '    default_type application/octet-stream;',
      '    access_log /var/log/nginx/access.log;',
      '    error_log /var/log/nginx/error.log;',
      '    map $http_upgrade $connection_upgrade {',
      '        default upgrade;',
      "        ''      close;",
      '    }',
      '    include /etc/nginx/conf.d/*.conf;',
      '    include /etc/nginx/opfield/conf.d/*.conf;',
      '}',
    ].join('\n');
    expect(service.validateGlobalConfig(content)).toEqual({ valid: true, errors: [] });
  });

  it("keeps the statements the node's current nginx.conf already has", () => {
    const current = 'user www-data;\nload_module modules/ngx_stream_module.so;\nevents {}\nhttp {}\n';
    expect(service.validateGlobalConfig(current, current).valid).toBe(true);
    expect(service.validateGlobalConfig('user root;\nevents {}\nhttp {}\n', current).errors).toEqual([
      'Forbidden directive "user" found on line 1',
    ]);
  });
});
