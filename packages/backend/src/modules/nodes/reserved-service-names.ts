import { BlockList, isIP } from 'node:net';

/**
 * Names a relay may not advertise: they belong to Opfield itself. Relay server certificates come from the System CA
 * that daemons trust for their control session, so a relay certificate naming Opfield's gRPC host, its internal
 * service names or a loopback address would let its holder answer for Opfield.
 */
const ALWAYS_RESERVED = new Set(['app', 'relay', 'localhost', 'registry', 'redis', 'postgres']);

function normalizeName(value: string): string {
  let name = value.trim().toLowerCase();
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  return name.endsWith('.') ? name.slice(0, -1) : name;
}

const LOOPBACK_OR_UNSPECIFIED = new BlockList();
LOOPBACK_OR_UNSPECIFIED.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_OR_UNSPECIFIED.addAddress('0.0.0.0', 'ipv4');
LOOPBACK_OR_UNSPECIFIED.addAddress('::1', 'ipv6');
LOOPBACK_OR_UNSPECIFIED.addAddress('::', 'ipv6');
LOOPBACK_OR_UNSPECIFIED.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

function isLoopbackOrUnspecified(name: string): boolean {
  const version = isIP(name);
  if (!version) return false;
  return LOOPBACK_OR_UNSPECIFIED.check(name, version === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Whether a relay service address is reserved: Opfield's own service names, loopback and unspecified addresses, any
 * `*.localhost` name, and the names on Opfield's gRPC listener certificate (controlPlaneNames).
 */
export function isReservedRelayServiceName(value: string, controlPlaneNames: Iterable<string> = []): boolean {
  const name = normalizeName(value);
  if (!name) return false;
  if (ALWAYS_RESERVED.has(name) || name.endsWith('.localhost') || isLoopbackOrUnspecified(name)) return true;
  for (const reserved of controlPlaneNames) {
    if (normalizeName(reserved) === name) return true;
  }
  return false;
}

/** The addresses among these that are reserved (isReservedRelayServiceName). */
export function reservedRelayServiceNames(
  addresses: readonly string[],
  controlPlaneNames: Iterable<string> = []
): string[] {
  const names = [...controlPlaneNames];
  return addresses.filter((address) => isReservedRelayServiceName(address, names));
}

/** The addresses a relay server certificate may name: every one that is not reserved. */
export function relayCertificateAddresses(
  addresses: readonly string[],
  controlPlaneNames: Iterable<string> = []
): string[] {
  const names = [...controlPlaneNames];
  return addresses.filter((address) => !isReservedRelayServiceName(address, names));
}

export function reservedRelayServiceNameMessage(reserved: readonly string[]): string {
  return `${reserved.join(', ')} ${reserved.length === 1 ? 'is' : 'are'} reserved for Opfield and cannot be a relay service address`;
}
