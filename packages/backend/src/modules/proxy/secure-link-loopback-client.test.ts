import { describe, expect, it } from 'vitest';
import {
  LOOPBACK_CLIENT_MARKER,
  secureLinkLoopbackClientAddress,
  withSecureLinkLoopbackClientBind,
} from './secure-link-loopback.js';

const KEY = 'a'.repeat(64);
const ROUTE = '11111111-1111-4111-8111-111111111111';
const OTHER_ROUTE = '33333333-3333-4333-8333-333333333333';

describe('Secure Link loopback client address', () => {
  it('gives every route its own address in 127.1.0.0-127.63.255.255, derived from a key', () => {
    const address = secureLinkLoopbackClientAddress(ROUTE, KEY);
    expect(address).toMatch(/^127\.([1-9]|[1-5][0-9]|6[0-3])\.[0-9]{1,3}\.[0-9]{1,3}$/);
    expect(secureLinkLoopbackClientAddress(ROUTE.toUpperCase(), KEY)).toBe(address);
    expect(secureLinkLoopbackClientAddress(OTHER_ROUTE, KEY)).not.toBe(address);
    expect(secureLinkLoopbackClientAddress(ROUTE, 'b'.repeat(64))).not.toBe(address);
  });

  it('binds the client address where a location proxies to the endpoints of one route', () => {
    const config = [
      'upstream opfield_secure_link_a {',
      '    server 127.64.0.1:17613 max_fails=1 fail_timeout=1s;',
      '    server 127.64.0.1:17613 max_fails=0 backup;',
      '    keepalive 64;',
      '}',
      'upstream mixed {',
      '    server 127.64.0.1:17613;',
      '    server 10.0.0.5:8080;',
      '}',
      'server {',
      '    location / {',
      '        proxy_pass https://opfield_secure_link_a;',
      '        proxy_http_version 1.1;',
      '    }',
      '    location /grpc/ {',
      '        grpc_pass grpc://opfield_secure_link_a;',
      '    }',
      '    location /direct/ {',
      '        proxy_pass http://127.64.0.1:17613/;',
      '    }',
      '    location /mixed/ {',
      '        proxy_pass http://mixed;',
      '    }',
      '    location /own/ {',
      '        proxy_bind 127.9.9.9;',
      '        proxy_pass http://opfield_secure_link_a;',
      '    }',
      '    location /if/ {',
      '        if ($arg_x) { proxy_pass http://opfield_secure_link_a; }',
      '    }',
      '}',
    ].join('\n');
    const bound = withSecureLinkLoopbackClientBind(config, new Map([['127.64.0.1:17613', '127.1.2.3']]));
    expect(bound).toContain(
      '        proxy_pass https://opfield_secure_link_a;\n        proxy_bind 127.1.2.3;\n        proxy_http_version 1.1;'
    );
    expect(bound).toContain('        grpc_pass grpc://opfield_secure_link_a;\n        grpc_bind 127.1.2.3;');
    expect(bound).toContain('        proxy_pass http://127.64.0.1:17613/;\n        proxy_bind 127.1.2.3;');
    expect(bound.match(/_bind 127\.1\.2\.3;/g)).toHaveLength(3);
    expect(bound).toContain('        proxy_pass http://mixed;\n    }');
    expect(bound).toContain('        proxy_bind 127.9.9.9;\n        proxy_pass http://opfield_secure_link_a;\n    }');
    // Some passes to the endpoint go without the bind: the daemon keeps the uid check for it.
    expect(bound).not.toContain(LOOPBACK_CLIENT_MARKER);
  });

  const ENDPOINT = new Map([['127.64.0.1:17613', '127.1.2.3']]);
  const UPSTREAM = 'upstream opfield_secure_link_a {\n    server 127.64.0.1:17613;\n}\n';

  it('marks an endpoint whose every pass in the config binds the client address', () => {
    const config = `${UPSTREAM}server {\n    location / {\n        proxy_pass http://opfield_secure_link_a;\n    }\n    location /api/ {\n        proxy_pass http://opfield_secure_link_a/api/;\n    }\n}`;
    const bound = withSecureLinkLoopbackClientBind(config, ENDPOINT);
    expect(bound.startsWith(`${LOOPBACK_CLIENT_MARKER} 127.64.0.1:17613 127.1.2.3\n`)).toBe(true);
    expect(bound.match(/proxy_bind 127\.1\.2\.3;/g)).toHaveLength(2);
  });

  it.each([
    ['a pass inside if', 'location / {\n        if ($arg_x) { proxy_pass http://opfield_secure_link_a; }\n    }'],
    [
      'a pass inside limit_except',
      'location / {\n        limit_except GET { proxy_pass http://opfield_secure_link_a; }\n    }',
    ],
    [
      'a location with its own bind',
      'location / {\n        proxy_bind 127.9.9.9;\n        proxy_pass http://opfield_secure_link_a;\n    }',
    ],
    ['a target read from a variable', 'location /v/ {\n        proxy_pass http://$arg_upstream;\n    }'],
    ['an upstream that mixes in another server', 'location /m/ {\n        proxy_pass http://mixed;\n    }'],
  ])('leaves the endpoint unmarked when the config has %s', (_case, location) => {
    const config = `${UPSTREAM}upstream mixed {\n    server 127.64.0.1:17613;\n    server 10.0.0.5:80;\n}\nserver {\n    location /ok/ {\n        proxy_pass http://opfield_secure_link_a;\n    }\n    ${location}\n}`;
    const bound = withSecureLinkLoopbackClientBind(config, ENDPOINT);
    expect(bound).toContain('proxy_bind 127.1.2.3;');
    expect(bound).not.toContain(LOOPBACK_CLIENT_MARKER);
  });

  it('leaves a config without Secure Link endpoints unchanged', () => {
    const config = 'server { location / { proxy_pass http://10.0.0.5:8080; } }';
    expect(withSecureLinkLoopbackClientBind(config, new Map([['127.64.0.1:17613', '127.1.2.3']]))).toBe(config);
    expect(withSecureLinkLoopbackClientBind(config, new Map())).toBe(config);
  });
});
