import { ACCESS_SIGN_IN_PREFIX } from './nginx-access-list.js';
import { type NginxConfigDirective, parseNginxConfig } from './nginx-config-tree.js';

/**
 * Requests one visitor may send to a route's sign-in page per second, and the burst above it, keyed by the client
 * address nginx resolved. Where the route takes the visitor's address from a CDN or trusted proxy (realip), that
 * address is the visitor's own; where it does not, the address may be shared by everyone behind one NAT or CDN edge,
 * and the limit is higher. Wrong passwords are limited per account and per list by Opfield itself, whatever the
 * address (access-sign-in.ts), so the higher limit leaves the account throttle as it is.
 */
export const ACCESS_SIGN_IN_CLIENT_LIMIT = { rate: '5r/s', burst: 20 } as const;
export const ACCESS_SIGN_IN_SHARED_ADDRESS_LIMIT = { rate: '20r/s', burst: 80 } as const;

/** The limit_req zone of a route's sign-in page: one per route config file (zone names are global in nginx). */
export function accessSignInZone(hostId: string): string {
  return `opfield_access_signin_${hostId.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function isSignInLocation(directive: NginxConfigDirective): boolean {
  return (
    directive.name === 'location' &&
    directive.args[0]?.value === '^~' &&
    directive.args.at(-1)?.value === ACCESS_SIGN_IN_PREFIX
  );
}

export function setsRealIpHeader(directives: NginxConfigDirective[]): boolean {
  return directives.some(
    (directive) =>
      directive.name === 'real_ip_header' || (!!directive.block && setsRealIpHeader(directive.block.children))
  );
}

export interface AccessSignInRateLimitOptions {
  /**
   * The route's client IP source resolves the visitor's address (realip directives the route renders); a config that
   * sets real_ip_header itself counts as resolved too.
   */
  clientAddressResolved?: boolean;
}

/**
 * Limits the requests each client address sends to the route's sign-in page (`/_opfield/access/`), before the node's
 * daemon passes a password on to Opfield: nginx refuses requests over the limit (its default 503). The zone is
 * declared at the top of the route's config file (http level, like the route's own rate limit). A config without a
 * sign-in page, or one that cannot be parsed, is returned unchanged.
 */
export function withAccessSignInRateLimit(
  rendered: string,
  hostId: string,
  options: AccessSignInRateLimitOptions = {}
): string {
  if (!rendered.includes(ACCESS_SIGN_IN_PREFIX)) return rendered;
  let directives: NginxConfigDirective[];
  try {
    directives = parseNginxConfig(rendered);
  } catch {
    return rendered;
  }
  const limit =
    options.clientAddressResolved || setsRealIpHeader(directives)
      ? ACCESS_SIGN_IN_CLIENT_LIMIT
      : ACCESS_SIGN_IN_SHARED_ADDRESS_LIMIT;
  const zone = accessSignInZone(hostId);
  const positions: number[] = [];
  const visit = (children: NginxConfigDirective[]) => {
    for (const directive of children) {
      if (!directive.block) continue;
      if (!isSignInLocation(directive)) {
        visit(directive.block.children);
      } else if (!directive.block.children.some((child) => child.name === 'limit_req')) {
        positions.push(directive.block.open + 1);
      }
    }
  };
  visit(directives);
  if (positions.length === 0) return rendered;
  let result = rendered;
  for (const position of positions.sort((left, right) => right - left)) {
    const lineStart = result.lastIndexOf('\n', position) + 1;
    const indent = `${/^[\t ]*/.exec(result.slice(lineStart, position))?.[0] ?? ''}    `;
    const line = `\n${indent}limit_req zone=${zone} burst=${limit.burst} nodelay;`;
    result = result.slice(0, position) + line + result.slice(position);
  }
  const declared = directives.some(
    (directive) =>
      directive.name === 'limit_req_zone' && directive.args.some((arg) => arg.value.startsWith(`zone=${zone}:`))
  );
  if (declared) return result;
  return `limit_req_zone $binary_remote_addr zone=${zone}:1m rate=${limit.rate};\n${result}`;
}
