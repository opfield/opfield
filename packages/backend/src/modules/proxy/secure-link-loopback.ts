import { createHmac } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { getEnv } from '@/config/env.js';
import type { DrizzleClient } from '@/db/client.js';
import { proxyAdditionalSecureLinks } from '@/db/schema/proxy-additional-secure-links.js';
import { proxyHosts } from '@/db/schema/proxy-hosts.js';
import { LEGACY_NGINX_RUN_PREFIX } from '@/lib/legacy-compat.js';
import { type NginxConfigDirective, parseNginxConfig } from './nginx-config-tree.js';

/**
 * Route Secure Link over loopback TCP (2.11.4). nginx reached a link's nginx daemon over a Unix socket, which has no
 * reset: when a stream was really cut (the daemon crashed, the node rebooted, every relay stayed away) nginx read a
 * clean end, and a response without Content-Length or chunked framing reached the client truncated without an error.
 * Over loopback TCP the daemon resets a cut stream, so nginx reports an upstream error and aborts the response.
 *
 * Every link listens on its own loopback address, 127.64.0.0 onwards from a slot unique across both link tables, on
 * one port (SECURE_LINK_LOOPBACK_PORT): the address names the link, so one rendered config fits every node of an
 * ingress group. The daemon also keeps the link's Unix socket, so configs rendered before (and a rollback) still work.
 */
export const NGINX_SECURE_LINK_LOOPBACK_CAPABILITY = 'nginx_secure_link_loopback_tcp_v1';

// legacy-name: the legacy secure links runtime directory of configs stored before 2.12.1 — remove once every node reports none
const SECURE_LINK_SOCKET_SERVER = new RegExp(
  String.raw`(\bserver\s+)unix:(?:\/run\/opfield-|${LEGACY_NGINX_RUN_PREFIX.replaceAll('/', '/')})secure-links\/([0-9a-fA-F-]{36})\.sock\b`,
  'g'
);

/** The loopback endpoint of the link with this slot ("127.a.b.c:port"); undefined without a slot. */
export function secureLinkLoopbackAddress(slot: number | null | undefined, port?: number): string | undefined {
  if (!Number.isInteger(slot) || (slot as number) < 1 || (slot as number) >= 192 * 65536) return undefined;
  const value = slot as number;
  return `127.${64 + (value >> 16)}.${(value >> 8) & 255}.${value & 255}:${port ?? getEnv().SECURE_LINK_LOOPBACK_PORT}`;
}

/** The Secure Link ids whose Unix socket an upstream server directive of config names. */
export function referencedSecureLinkIds(config: string): string[] {
  return [...new Set([...config.matchAll(SECURE_LINK_SOCKET_SERVER)].map((match) => match[2]!.toLowerCase()))];
}

/**
 * Points every upstream server directive at a link's Unix socket to the link's loopback endpoint instead, for the
 * links addresses has. Templates (built-in and custom) keep rendering socket paths; only the server directives the
 * daemon serves on loopback change, so a config never names an endpoint without its link behind it.
 */
export function withSecureLinkLoopbackUpstreams(config: string, addresses: ReadonlyMap<string, string>): string {
  if (addresses.size === 0) return config;
  return config.replace(SECURE_LINK_SOCKET_SERVER, (whole, prefix: string, id: string) => {
    const address = addresses.get(id.toLowerCase());
    return address ? `${prefix}${address}` : whole;
  });
}

export interface SecureLinkLoopbackEndpoint {
  address: string;
  /** The route the link belongs to. */
  routeId: string;
}

/** The loopback endpoints of the links config references, with the routes they belong to. */
export async function secureLinkLoopbackEndpoints(
  db: DrizzleClient,
  config: string
): Promise<Map<string, SecureLinkLoopbackEndpoint>> {
  const ids = referencedSecureLinkIds(config);
  const endpoints = new Map<string, SecureLinkLoopbackEndpoint>();
  if (ids.length === 0) return endpoints;
  const [hosts, additional] = await Promise.all([
    db
      .select({ id: proxyHosts.id, slot: proxyHosts.secureLinkLoopbackSlot, routeId: proxyHosts.id })
      .from(proxyHosts)
      .where(inArray(proxyHosts.id, ids)),
    db
      .select({
        id: proxyAdditionalSecureLinks.id,
        slot: proxyAdditionalSecureLinks.loopbackSlot,
        routeId: proxyAdditionalSecureLinks.proxyHostId,
      })
      .from(proxyAdditionalSecureLinks)
      .where(inArray(proxyAdditionalSecureLinks.id, ids)),
  ]);
  for (const row of [...hosts, ...additional]) {
    const address = secureLinkLoopbackAddress(row.slot);
    if (address) endpoints.set(row.id.toLowerCase(), { address, routeId: row.routeId ?? '' });
  }
  return endpoints;
}

/** The loopback endpoints of the links config references. */
export async function secureLinkLoopbackAddresses(db: DrizzleClient, config: string): Promise<Map<string, string>> {
  const endpoints = await secureLinkLoopbackEndpoints(db, config);
  return new Map([...endpoints].map(([id, endpoint]) => [id, endpoint.address]));
}

/**
 * The source address nginx connects to a route's Secure Link loopback endpoints from (127.1.0.0-127.63.255.255,
 * derived from the route id with a key only Opfield holds). Once the node's configs bind it (proxy_bind), the daemon
 * accepts a loopback connection to a link only from the address of the route the link belongs to: another process
 * on the node does not know that address, and a config without the bind does not reach the link.
 */
export function secureLinkLoopbackClientAddress(routeId: string, key = getEnv().PKI_MASTER_KEY): string {
  const digest = createHmac('sha256', Buffer.from(key, 'hex'))
    .update(`secure-link-loopback-client:${routeId.toLowerCase()}`)
    .digest();
  const value = digest.readUInt32BE(0) % (63 * 65536);
  return `127.${1 + (value >>> 16)}.${(value >>> 8) & 255}.${value & 255}`;
}

const BIND_DIRECTIVES: Readonly<Record<string, string>> = { proxy_pass: 'proxy_bind', grpc_pass: 'grpc_bind' };
const BIND_NAMES: ReadonlySet<string> = new Set(Object.values(BIND_DIRECTIVES));

/** The host of a proxy_pass/grpc_pass target: an upstream name or host:port ("" for a variable or a socket). */
function passTargetHost(target: string): string {
  const withoutScheme = target.replace(/^[a-z]+:\/\//i, '');
  if (withoutScheme.includes('$') || withoutScheme.startsWith('unix:')) return '';
  return withoutScheme.split('/')[0] ?? '';
}

function lineIndent(config: string, position: number): string {
  const lineStart = config.lastIndexOf('\n', position - 1) + 1;
  return /^[ \t]*/.exec(config.slice(lineStart, position))?.[0] ?? '';
}

function upstreamServers(directives: readonly NginxConfigDirective[], into = new Map<string, string[]>()) {
  for (const directive of directives) {
    if (directive.name === 'upstream' && directive.block && directive.args[0]) {
      into.set(
        directive.args[0].value,
        directive.block.children.filter((child) => child.name === 'server').map((child) => child.args[0]?.value ?? '')
      );
    } else if (directive.block) {
      upstreamServers(directive.block.children, into);
    }
  }
  return into;
}

/**
 * The line a config starts with for each Secure Link loopback endpoint all of whose passes in the config bind the
 * route's client address. The daemon serves an endpoint to that address only while every config that names the
 * endpoint carries this line (and the configs are past a reload); otherwise the nginx workers' uid check alone.
 */
export const LOOPBACK_CLIENT_MARKER = '# opfield-loopback-client';

/** Every `<module>_pass` directive nginx has: each can reach an upstream that names an endpoint. */
const PASS_DIRECTIVE = /^(?:proxy|grpc|fastcgi|uwsgi|scgi|memcached)_pass$/;

/**
 * Makes nginx connect to Secure Link loopback endpoints from the client address of the route each link belongs to
 * (clientByAddress: endpoint to address): a proxy_bind (grpc_bind) after every proxy_pass (grpc_pass) of a location
 * whose upstream servers are all endpoints with one client address. A location that binds on its own, a target that
 * mixes in other servers and a pass inside `if` or `limit_except` are left as they are. An endpoint gets the
 * LOOPBACK_CLIENT_MARKER line only when every pass of the config that reaches it was given the bind: a target nginx
 * reads from a variable could reach any of them, so it leaves every endpoint of the config unmarked.
 */
export function withSecureLinkLoopbackClientBind(config: string, clientByAddress: ReadonlyMap<string, string>): string {
  if (clientByAddress.size === 0) return config;
  let tree: NginxConfigDirective[];
  try {
    tree = parseNginxConfig(config);
  } catch {
    return config;
  }
  const upstreams = upstreamServers(tree);
  const endpointsOf = (target: string): string[] => {
    const host = passTargetHost(target);
    return (upstreams.get(host) ?? [host]).filter((server) => clientByAddress.has(server));
  };
  const clientFor = (target: string): string | undefined => {
    const host = passTargetHost(target);
    const clients = new Set((upstreams.get(host) ?? [host]).map((server) => clientByAddress.get(server)));
    return clients.size === 1 ? [...clients][0] : undefined;
  };
  const insertions: { at: number; text: string }[] = [];
  const bound = new Set<string>();
  const unbound = new Set<string>();
  let variableTarget = false;
  const visit = (directives: readonly NginxConfigDirective[], context: string) => {
    const inLocation = context === 'location';
    const bindsOnItsOwn = inLocation && directives.some((directive) => BIND_NAMES.has(directive.name));
    for (const directive of directives) {
      const target = directive.args[0]?.value;
      if (PASS_DIRECTIVE.test(directive.name) && target) {
        if (/^(?:[a-z]+:\/\/)?[^/]*\$/i.test(target)) variableTarget = true;
        const bind = BIND_DIRECTIVES[directive.name];
        const client = inLocation && !bindsOnItsOwn && bind ? clientFor(target) : undefined;
        if (client && bind) {
          insertions.push({ at: directive.end, text: `\n${lineIndent(config, directive.start)}${bind} ${client};` });
        }
        for (const endpoint of endpointsOf(target)) (client ? bound : unbound).add(endpoint);
      }
      if (directive.block) visit(directive.block.children, directive.name);
    }
  };
  visit(tree, '');
  let result = config;
  for (const insertion of insertions.sort((a, b) => b.at - a.at)) {
    result = `${result.slice(0, insertion.at)}${insertion.text}${result.slice(insertion.at)}`;
  }
  const covered = variableTarget ? [] : [...bound].filter((endpoint) => !unbound.has(endpoint)).sort();
  const markers = covered.map((endpoint) => `${LOOPBACK_CLIENT_MARKER} ${endpoint} ${clientByAddress.get(endpoint)}\n`);
  return `${markers.join('')}${result}`;
}
