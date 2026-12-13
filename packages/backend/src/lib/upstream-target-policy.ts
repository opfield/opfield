import { isIP } from 'node:net';
import { ipInAnyCidr, normalizeIp } from '@/lib/ip-cidr.js';

/**
 * Where a route without proxy:unrestricted may send its traffic from the ingress node. Addresses on the node itself
 * (loopback, every Secure Link listener in 127.64.0.0/10 included), link-local and cloud metadata addresses, the
 * unspecified address and Unix sockets reach the node's own services and the listeners of other routes, so only a
 * holder of proxy:unrestricted may name them. A hostname is checked by its name only: what it resolves to on the node
 * is the Secure Link listener's own check (the per-route client address).
 */
const NODE_LOCAL_CIDRS = [
  '0.0.0.0/8',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '100.100.100.200/32',
  '::/128',
  '::1/128',
  'fe80::/10',
  'fd00:ec2::254/128',
];

const NODE_LOCAL_NAMES = /^(?:localhost|localhost\.localdomain|ip6-localhost|ip6-loopback)\.?$|\.localhost\.?$/i;

/** Upstream block names Opfield renders for routes (current and pre-Opfield): never a hostname of a route. */
const OPFIELD_UPSTREAM_NAME = /^(?:opfield|gateway)_/i;

/**
 * The IPv4 address the resolver of the node reads from a numeric host (inet_aton: 1 to 4 parts, each decimal, octal
 * with a leading 0 or hex with 0x), so 2130706433, 127.1 and 0x7f.1 are 127.0.0.1 too. Null for anything else.
 */
export function numericIpv4(host: string): string | null {
  const parts = host.replace(/\.$/, '').split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    let value: number;
    if (/^0x[0-9a-f]*$/i.test(part)) value = part.length === 2 ? 0 : Number.parseInt(part.slice(2), 16);
    else if (/^0[0-7]*$/.test(part)) value = Number.parseInt(part, 8);
    else if (/^[1-9][0-9]*$/.test(part)) value = Number(part);
    else return null;
    if (!Number.isFinite(value)) return null;
    values.push(value);
  }
  const last = values.pop()!;
  if (values.some((value) => value > 255) || last >= 2 ** (8 * (4 - values.length))) return null;
  let address = 0;
  for (const value of values) address = address * 256 + value;
  address = address * 2 ** (8 * (4 - values.length)) + last;
  return [24, 16, 8, 0].map((shift) => Math.floor(address / 2 ** shift) % 256).join('.');
}

/** Why a route without proxy:unrestricted may not send traffic to this host; null when it may. */
export function upstreamHostRefusal(rawHost: string): string | null {
  const host = rawHost.trim().replace(/^\[(.*)\]$/, '$1');
  if (!host) return 'An upstream host is required';
  if (host.toLowerCase().startsWith('unix:')) return 'Unix socket upstreams need proxy:unrestricted';
  const address = isIP(host) !== 0 ? normalizeIp(host) : numericIpv4(host);
  if (address) {
    return ipInAnyCidr(address, NODE_LOCAL_CIDRS)
      ? `Upstream ${rawHost} is an address of the ingress node, link-local or metadata; it needs proxy:unrestricted`
      : null;
  }
  if (NODE_LOCAL_NAMES.test(host)) return `Upstream ${rawHost} names the ingress node; it needs proxy:unrestricted`;
  if (OPFIELD_UPSTREAM_NAME.test(host)) return `Upstream ${rawHost} is reserved for Opfield-managed upstreams`;
  return null;
}

export interface UpstreamTarget {
  /** Host as written (brackets removed), or the socket path after `unix:`. */
  host: string;
  unix: boolean;
  /** The target names an explicit port (nginx then never looks the host up among upstream blocks). */
  hasPort: boolean;
  /** The host part holds an nginx variable, so nginx decides it per request. */
  variableHost: boolean;
}

/**
 * The target of an nginx `*_pass` directive or upstream `server` entry: `[scheme://]host[:port][/uri]` or
 * `[scheme://]unix:/path[:uri]`.
 */
export function parseUpstreamTarget(value: string): UpstreamTarget {
  const withoutScheme = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  if (/^unix:/i.test(withoutScheme)) {
    return { host: withoutScheme.slice(5).split(':')[0] ?? '', unix: true, hasPort: false, variableHost: false };
  }
  const authority = withoutScheme.split(/[/?]/, 1)[0] ?? '';
  let host = authority;
  let hasPort = false;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    host = end > 0 ? authority.slice(1, end) : authority;
    hasPort = end > 0 && authority.slice(end + 1).startsWith(':');
  } else if (authority.includes(':')) {
    host = authority.slice(0, authority.lastIndexOf(':'));
    hasPort = true;
  }
  return { host, unix: false, hasPort, variableHost: host.includes('$') };
}
