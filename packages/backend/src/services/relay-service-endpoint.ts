import { AppError } from '@/middleware/error-handler.js';
import { isValidNodeServiceAddress } from '@/modules/nodes/node-service-address.js';
import { reservedRelayServiceNameMessage, reservedRelayServiceNames } from '@/modules/nodes/reserved-service-names.js';

/** The relay worker's default service port: the relay installer binds it unless given --service-port. */
export const DEFAULT_RELAY_SERVICE_PORT = 9443;

/** Advertised by relay supervisors that move their worker to another TCP port (SetRelayServicePortCommand). */
export const RELAY_SERVICE_PORT_CAPABILITY = 'relay_service_port_v1';

const MAX_ADVERTISED_ADDRESSES = 10;

export function isRelayServicePort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * The service port an operator chose when creating a relay node. The node keeps it in its metadata until the relay
 * enrolls; from then on the relay instance holds the port daemons dial.
 */
export function requestedRelayServicePort(metadata: unknown): number {
  const port =
    metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).relayServicePort : undefined;
  return isRelayServicePort(port) ? port : DEFAULT_RELAY_SERVICE_PORT;
}

export interface RelayServiceEndpoint {
  servicePort: number;
  advertisedAddresses: string[];
}

/**
 * Where a relay supervisor's runtime status says daemons reach its worker, when that differs from what Opfield holds;
 * null when it does not. The supervisor reports the port its worker listens on, and that port is what daemons must
 * dial, whatever was chosen when the node was created.
 *
 * The addresses stay the ones an operator configured: when the relay was created, or confirmed later in its settings
 * (setRelayAdvertisedAddresses). The relay's server certificate names them and daemons are sent to them, so a relay
 * must not choose them itself; the addresses a report names are only observations.
 */
export function reportedRelayServiceEndpoint(
  current: { servicePort: number; advertisedAddresses: readonly string[] },
  report: { servicePort?: number | null; advertisedAddresses?: readonly string[] | null }
): RelayServiceEndpoint | null {
  const servicePort = isRelayServicePort(report.servicePort) ? report.servicePort : current.servicePort;
  if (servicePort === current.servicePort) return null;
  return { servicePort, advertisedAddresses: [...current.advertisedAddresses] };
}

/**
 * The addresses an operator gives a relay, trimmed and without repeats; throws a 400 for an invalid list or one naming
 * Opfield itself (controlPlaneNames: the names on its gRPC listener certificate).
 */
export function operatorRelayAddresses(addresses: readonly string[], controlPlaneNames: Iterable<string>): string[] {
  const unique = [...new Set(addresses.map((address) => address.trim()))];
  if (!unique.length || unique.length > MAX_ADVERTISED_ADDRESSES) {
    throw new AppError(
      400,
      'INVALID_RELAY_ADDRESSES',
      `A relay advertises 1 to ${MAX_ADVERTISED_ADDRESSES} service addresses`
    );
  }
  const invalid = unique.filter((address) => address.length > 255 || !isValidNodeServiceAddress(address));
  if (invalid.length) {
    throw new AppError(400, 'INVALID_RELAY_ADDRESSES', `Not an IP address or hostname: ${invalid.join(', ')}`);
  }
  const reserved = reservedRelayServiceNames(unique, controlPlaneNames);
  if (reserved.length) throw new AppError(400, 'RESERVED_SERVICE_ADDRESS', reservedRelayServiceNameMessage(reserved));
  return unique;
}

/**
 * The endpoint a relay's runtime status moves it to, only once the relay serves there (ready or draining): a worker
 * still trying a port (a port change that may roll back, a worker that cannot bind) reports no state that serves, and
 * daemons must not be handed that port. Null when the endpoint stays.
 */
export function servedRelayServiceEndpoint(
  current: { servicePort: number; advertisedAddresses: readonly string[] },
  report: { servicePort?: number | null; advertisedAddresses?: readonly string[] | null },
  state: string
): RelayServiceEndpoint | null {
  if (state !== 'ready' && state !== 'draining') return null;
  return reportedRelayServiceEndpoint(current, report);
}
