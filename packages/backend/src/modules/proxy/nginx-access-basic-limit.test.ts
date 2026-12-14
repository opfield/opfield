import { describe, expect, it } from 'vitest';
import { accessBasicZone, withAccessBasicRateLimit } from './nginx-access-basic-limit.js';
import { type NginxConfigDirective, parseNginxConfig } from './nginx-config-tree.js';

const HOST_ID = '11111111-1111-4111-8111-111111111111';
const ZONE = accessBasicZone(HOST_ID);
const OURS = `limit_req zone=${ZONE} burst=100 nodelay`;

const CONFIG = `limit_req_zone $binary_remote_addr zone=ratelimit_x:10m rate=5r/s;
server {
    listen 80;
    limit_req zone=ratelimit_x burst=10 nodelay;
    location / {
        auth_basic "Restricted Access";
        auth_basic_user_file /etc/nginx/opfield/htpasswd/access-list-abc;
        location /inner {
            limit_req zone=other burst=5;
        }
        location /plain {
            proxy_pass http://127.0.0.1:8080;
        }
        location /open {
            auth_basic off;
            limit_req zone=other burst=5;
        }
    }
    location /public {
        proxy_pass http://127.0.0.1:8080;
    }
}
`;

function limits(config: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const visit = (directives: NginxConfigDirective[]) => {
    for (const directive of directives) {
      if (!directive.block) continue;
      const key = directive.name === 'location' ? directive.args.map((arg) => arg.value).join(' ') : directive.name;
      found.set(
        key,
        directive.block.children
          .filter((child) => child.name === 'limit_req')
          .map((child) => `limit_req ${child.args.map((arg) => arg.raw).join(' ')}`)
          .sort()
      );
      visit(directive.block.children);
    }
  };
  visit(parseNginxConfig(config));
  return found;
}

describe('basic authentication limit of locations nginx checks a list password in', () => {
  it('limits each protected block without dropping a limit it inherited', () => {
    const result = withAccessBasicRateLimit(CONFIG, HOST_ID, { clientAddressResolved: true });
    const byBlock = limits(result);
    // The protected location had no limit_req of its own: it keeps the server's next to the new one.
    expect(byBlock.get('/')).toEqual([OURS, 'limit_req zone=ratelimit_x burst=10 nodelay']);
    // A location inside with limits of its own gets it too; one without inherits it.
    expect(byBlock.get('/inner')).toEqual([OURS, 'limit_req zone=other burst=5']);
    expect(byBlock.get('/plain')).toEqual([]);
    // No password check, no limit.
    expect(byBlock.get('/open')).toEqual(['limit_req zone=other burst=5']);
    expect(byBlock.get('/public')).toEqual([]);
    expect(byBlock.get('server')).toEqual(['limit_req zone=ratelimit_x burst=10 nodelay']);
    expect(result.startsWith(`limit_req_zone $binary_remote_addr zone=${ZONE}:1m rate=10r/s;\n`)).toBe(true);
    // Rendering again changes nothing.
    expect(withAccessBasicRateLimit(result, HOST_ID, { clientAddressResolved: true })).toBe(result);
  });

  it('allows several visitors on one address when the route does not resolve client addresses', () => {
    const result = withAccessBasicRateLimit(CONFIG, HOST_ID);
    expect(limits(result).get('/')).toEqual([
      `limit_req zone=${ZONE} burst=400 nodelay`,
      'limit_req zone=ratelimit_x burst=10 nodelay',
    ]);
    expect(result.startsWith(`limit_req_zone $binary_remote_addr zone=${ZONE}:1m rate=40r/s;\n`)).toBe(true);
    const resolvedHere = `real_ip_header X-Forwarded-For;\n${CONFIG}`;
    expect(withAccessBasicRateLimit(resolvedHere, HOST_ID)).toContain(`limit_req zone=${ZONE} burst=100 nodelay`);
  });

  it('leaves a config without a list password file, or one it cannot parse, as it is', () => {
    const plain = 'server {\n    location / {\n        auth_basic_user_file /etc/nginx/other;\n    }\n}\n';
    expect(withAccessBasicRateLimit(plain, HOST_ID)).toBe(plain);
    const broken = 'server {\n    auth_basic_user_file /etc/nginx/opfield/htpasswd/access-list-abc;\n';
    expect(withAccessBasicRateLimit(broken, HOST_ID)).toBe(broken);
  });
});
