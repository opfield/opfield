import { type AccessSignInRateLimitOptions, setsRealIpHeader } from './nginx-access-signin-limit.js';
import { type NginxConfigDirective, parseNginxConfig } from './nginx-config-tree.js';

/**
 * Requests per second, and the burst above it, one client address sends to a location nginx protects with an access
 * list's basic authentication (auth_basic with the list's htpasswd file). nginx checks the password of every such
 * request with bcrypt in its worker and keeps no count of wrong ones, so the rate is bounded per address. The values
 * are above what one visitor with the right password sends: nginx itself checks only some ten of those a second on a
 * worker.
 */
export const ACCESS_BASIC_LIMIT = { rate: '10r/s', burst: 100 } as const;
/**
 * The limit when the route does not resolve the visitor's address: everyone behind one proxy or NAT address then
 * shares it, so it allows what several visitors send at once.
 */
export const ACCESS_BASIC_SHARED_ADDRESS_LIMIT = { rate: '40r/s', burst: 400 } as const;

const PASSWORD_FILE_MARKER = '/htpasswd/access-list-';

/** The limit_req zone of a route's basic authentication: one per route config file (zone names are global in nginx). */
export function accessBasicZone(hostId: string): string {
  return `opfield_access_basic_${hostId.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

const LIMITED_BLOCKS = new Set(['server', 'location']);

function checksListPassword(children: NginxConfigDirective[]): boolean {
  return children.some(
    (child) => child.name === 'auth_basic_user_file' && (child.args[0]?.value ?? '').includes(PASSWORD_FILE_MARKER)
  );
}

function turnsBasicOff(children: NginxConfigDirective[]): boolean {
  return children.some((child) => child.name === 'auth_basic' && child.args[0]?.value === 'off');
}

/**
 * Adds the route's basic authentication limit to every server or location block that checks an access list's
 * htpasswd file, and to the blocks inside one that set limit_req of their own (they would not inherit it). A block
 * without limit_req of its own inherits the outer ones; the limit is added there with copies of those, so nothing it
 * inherited stops applying. The zone is declared at the top of the file. A config without such a block, or one that
 * cannot be parsed, is returned unchanged.
 */
export function withAccessBasicRateLimit(
  rendered: string,
  hostId: string,
  options: AccessSignInRateLimitOptions = {}
): string {
  if (!rendered.includes(PASSWORD_FILE_MARKER)) return rendered;
  let directives: NginxConfigDirective[];
  try {
    directives = parseNginxConfig(rendered);
  } catch {
    return rendered;
  }
  const limit =
    options.clientAddressResolved || setsRealIpHeader(directives)
      ? ACCESS_BASIC_LIMIT
      : ACCESS_BASIC_SHARED_ADDRESS_LIMIT;
  const zone = accessBasicZone(hostId);
  const limitLine = `limit_req zone=${zone} burst=${limit.burst} nodelay;`;
  const ownLimits = (children: NginxConfigDirective[]) =>
    children.filter((child) => child.name === 'limit_req').map((child) => rendered.slice(child.start, child.end));
  const edits: Array<{ position: number; lines: string[] }> = [];
  const visit = (children: NginxConfigDirective[], inherited: string[], protectedAbove: boolean) => {
    for (const directive of children) {
      if (!directive.block || !LIMITED_BLOCKS.has(directive.name)) continue;
      const body = directive.block.children;
      const own = ownLimits(body);
      const checksHere = checksListPassword(body);
      const isProtected = checksHere || (protectedAbove && !turnsBasicOff(body));
      let effective = own.length > 0 ? own : inherited;
      if (isProtected && (checksHere || own.length > 0) && !effective.some((line) => line.includes(`zone=${zone} `))) {
        edits.push({ position: directive.block.open + 1, lines: [...(own.length > 0 ? [] : inherited), limitLine] });
        effective = [...effective, limitLine];
      }
      visit(body, effective, isProtected);
    }
  };
  visit(directives, ownLimits(directives), false);
  if (edits.length === 0) return rendered;
  let result = rendered;
  for (const { position, lines } of edits.sort((left, right) => right.position - left.position)) {
    const lineStart = result.lastIndexOf('\n', position) + 1;
    const indent = `${/^[\t ]*/.exec(result.slice(lineStart, position))?.[0] ?? ''}    `;
    result = result.slice(0, position) + lines.map((line) => `\n${indent}${line}`).join('') + result.slice(position);
  }
  const declared = directives.some(
    (directive) =>
      directive.name === 'limit_req_zone' && directive.args.some((arg) => arg.value.startsWith(`zone=${zone}:`))
  );
  if (declared) return result;
  return `limit_req_zone $binary_remote_addr zone=${zone}:1m rate=${limit.rate};\n${result}`;
}
