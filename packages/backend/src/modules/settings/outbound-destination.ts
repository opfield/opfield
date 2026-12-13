import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import type { Env } from '@/config/env.js';
import { container, TOKENS } from '@/container.js';
import { ipInAnyCidr, isAlwaysBlockedOutboundIp, isPrivateIp, normalizeIp } from '@/lib/ip-cidr.js';
import { GeneralSettingsService } from './general-settings.service.js';
import {
  getSelfAddresses,
  type OutboundWebhookPolicy,
  OutboundWebhookPolicyService,
  resolveTargetAddresses,
} from './outbound-webhook-policy.service.js';

/**
 * Destinations Opfield connects to for a user: external databases, key-value stores, ClickHouse and storage
 * servers. They follow the outbound network policy of webhooks (private ranges only when allowlisted), and the
 * control plane's own services are refused whatever the allowlist says: the Compose services, the hosts of
 * DATABASE_URL and REDIS_URL, Opfield's own addresses, loopback, link-local and metadata addresses.
 */
export interface OutboundDestinationCheck {
  host: string;
  resolvedAddresses: string[];
  allowed: boolean;
  reason?: string;
}

/** Error code a policy lookup fails a connection with. */
export const OUTBOUND_DESTINATION_BLOCKED_CODE = 'EOUTBOUNDPOLICY';

const CONTROL_PLANE_SERVICE_NAMES = ['app', 'relay', 'registry', 'postgres', 'redis'] as const;
const CONTROL_PLANE_ADDRESS_CACHE_MS = 60_000;

let controlPlaneAddressCache: { key: string; expiresAt: number; addresses: Set<string> } | null = null;

function hostnameOf(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.includes('://') ? raw : `tcp://${raw}`);
    return normalizeDestinationHost(url.hostname);
  } catch {
    return null;
  }
}

/** A host as Opfield compares it: lower case, without IPv6 brackets or a trailing root dot. */
export function normalizeDestinationHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  while (value.endsWith('.')) value = value.slice(0, -1);
  return normalizeIp(value) ?? value;
}

/** Host names of the control plane: its Compose services and the hosts its own connection URLs name. */
export function controlPlaneHostnames(env: Partial<Env>): Set<string> {
  const names = [
    ...CONTROL_PLANE_SERVICE_NAMES,
    hostnameOf(env.DATABASE_URL),
    hostnameOf(env.REDIS_URL),
    hostnameOf(env.OPFIELD_RELAY_TARGET),
    env.OPFIELD_RELAY_SERVICE_NAME ? normalizeDestinationHost(env.OPFIELD_RELAY_SERVICE_NAME) : null,
    hostnameOf(process.env.OPFIELD_INTERNAL_REGISTRY_URL || 'http://registry:5000'),
  ];
  return new Set(names.filter((name): name is string => Boolean(name)));
}

/** The addresses the control-plane host names resolve to from here (kept for a minute). */
export async function controlPlaneAddresses(
  env: Partial<Env>,
  resolve: (hostname: string) => Promise<string[]> = resolveTargetAddresses
): Promise<Set<string>> {
  const names = [...controlPlaneHostnames(env)].sort();
  const key = names.join(',');
  const now = Date.now();
  if (controlPlaneAddressCache && controlPlaneAddressCache.key === key && controlPlaneAddressCache.expiresAt > now) {
    return controlPlaneAddressCache.addresses;
  }
  const addresses = new Set<string>();
  await Promise.all(
    names.map(async (name) => {
      try {
        for (const address of await resolve(name)) addresses.add(address);
      } catch {
        /* not resolvable from here: no address to protect under this name */
      }
    })
  );
  controlPlaneAddressCache = { key, expiresAt: now + CONTROL_PLANE_ADDRESS_CACHE_MS, addresses };
  return addresses;
}

/** Test hook: forget the resolved control-plane addresses. */
export function resetControlPlaneAddressCache(): void {
  controlPlaneAddressCache = null;
}

/** The policy decision for addresses a destination resolved to. Pure: every input is passed in. */
export function evaluateDestinationAddresses(
  host: string,
  addresses: string[],
  policy: OutboundWebhookPolicy,
  controlPlane: ReadonlySet<string>,
  self: ReadonlySet<string>
): OutboundDestinationCheck {
  if (addresses.length === 0) {
    return { host, resolvedAddresses: [], allowed: false, reason: `${host} did not resolve to an IP address` };
  }
  for (const ip of addresses) {
    const refuse = (reason: string): OutboundDestinationCheck => ({
      host,
      resolvedAddresses: addresses,
      allowed: false,
      reason,
    });
    if (isAlwaysBlockedOutboundIp(ip)) return refuse(`Address ${ip} is not allowed`);
    if (controlPlane.has(ip)) return refuse(`Address ${ip} belongs to an Opfield control-plane service`);
    if (self.has(ip)) return refuse(`Address ${ip} is an Opfield address`);
    if (isPrivateIp(ip) && (!policy.allowPrivateNetworks || !ipInAnyCidr(ip, policy.allowedPrivateCidrs))) {
      return refuse(`Address ${ip} is private and not allowlisted in the outbound network policy`);
    }
  }
  return { host, resolvedAddresses: addresses, allowed: true };
}

export async function checkOutboundDestination(
  rawHost: string,
  policy: OutboundWebhookPolicy,
  env: Env,
  publicUrl?: string | null
): Promise<OutboundDestinationCheck> {
  const host = normalizeDestinationHost(rawHost ?? '');
  if (!host) return { host, resolvedAddresses: [], allowed: false, reason: 'The destination has no host' };
  if (controlPlaneHostnames(env).has(host)) {
    return { host, resolvedAddresses: [], allowed: false, reason: `${host} is an Opfield control-plane service` };
  }
  let addresses: string[];
  try {
    addresses = await resolveTargetAddresses(host);
  } catch {
    return { host, resolvedAddresses: [], allowed: false, reason: `${host} did not resolve to an IP address` };
  }
  const [controlPlane, self] = await Promise.all([controlPlaneAddresses(env), getSelfAddresses(env, publicUrl)]);
  return evaluateDestinationAddresses(host, addresses, policy, controlPlane, self);
}

/** checkOutboundDestination with the installation's policy, environment and public URL. */
export async function checkConfiguredOutboundDestination(host: string): Promise<OutboundDestinationCheck> {
  const env = container.resolve<Env>(TOKENS.Env);
  const policy = await container.resolve(OutboundWebhookPolicyService).getConfig();
  const publicUrl = container.isRegistered(GeneralSettingsService)
    ? container.resolve(GeneralSettingsService).getCachedPublicUrl()
    : null;
  return checkOutboundDestination(host, policy, env, publicUrl);
}

/** An Error a refused destination fails with; `code` is OUTBOUND_DESTINATION_BLOCKED_CODE. */
export function outboundDestinationBlockedError(check: OutboundDestinationCheck): Error & { code: string } {
  return Object.assign(
    new Error(
      `The destination ${check.host} is refused by the outbound network policy: ${check.reason ?? 'not allowed'}`
    ),
    { code: OUTBOUND_DESTINATION_BLOCKED_CODE }
  );
}

/**
 * A `lookup` for sockets (http.Agent, net.connect) that resolves a host once, applies the destination policy to
 * every address and connects only to the addresses it checked, so a second DNS answer cannot move the connection.
 */
export function outboundPolicyLookup(
  check: (host: string) => Promise<OutboundDestinationCheck> = checkConfiguredOutboundDestination
): LookupFunction {
  return ((hostname: string, options: unknown, callback: unknown) => {
    const done = (typeof options === 'function' ? options : callback) as (
      error: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void;
    const opts = (typeof options === 'object' && options !== null ? options : {}) as { all?: boolean; family?: number };
    check(hostname).then(
      (result) => {
        if (!result.allowed) {
          done(outboundDestinationBlockedError(result), opts.all ? [] : '', 4);
          return;
        }
        const wanted = opts.family === 4 || opts.family === 6 ? opts.family : 0;
        const entries = result.resolvedAddresses
          .map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
          .filter((entry) => wanted === 0 || entry.family === wanted);
        if (entries.length === 0) {
          const error = Object.assign(new Error(`${hostname} has no address of the requested family`), {
            code: 'ENOTFOUND',
          });
          done(error, opts.all ? [] : '', 4);
          return;
        }
        if (opts.all) done(null, entries);
        else done(null, entries[0]!.address, entries[0]!.family);
      },
      (error: unknown) => done(error as NodeJS.ErrnoException, opts.all ? [] : '', 4)
    );
  }) as LookupFunction;
}
