import type { LookupFunction } from 'node:net';
import { container } from '@/container.js';
import { isPrivateIp } from '@/lib/ip-cidr.js';
import {
  checkConfiguredOutboundDestination,
  type OutboundDestinationCheck,
  outboundPolicyLookup,
} from './outbound-destination.js';
import { OutboundWebhookPolicyService } from './outbound-webhook-policy.service.js';

/** Whether the outbound policy refuses private networks for data connections (off unless an admin turned it on). */
async function privateDataConnectionsRefused(): Promise<boolean> {
  if (!container.isRegistered(OutboundWebhookPolicyService)) return false;
  return (await container.resolve(OutboundWebhookPolicyService).getConfig()).blockPrivateDataConnections;
}

/**
 * The destination policy for external databases, key-value stores, ClickHouse and storage servers: the outbound
 * destination policy, and with `blockPrivateDataConnections` on, no private network address either. Any refused
 * address refuses the destination, as in the outbound destination policy.
 */
export async function checkDataConnectionDestination(
  host: string,
  check: (host: string) => Promise<OutboundDestinationCheck> = checkConfiguredOutboundDestination,
  refusePrivate: () => Promise<boolean> = privateDataConnectionsRefused
): Promise<OutboundDestinationCheck> {
  const result = await check(host);
  if (!result.allowed || !(await refusePrivate())) return result;
  const privateAddress = result.resolvedAddresses.find((address) => isPrivateIp(address));
  if (!privateAddress) return result;
  return {
    ...result,
    allowed: false,
    reason: `Address ${privateAddress} is on a private network, which the outbound policy refuses for data connections`,
  };
}

/** outboundPolicyLookup under the data-connection policy: sockets connect only to addresses it checked. */
export function dataConnectionPolicyLookup(
  check: (host: string) => Promise<OutboundDestinationCheck> = (host) => checkDataConnectionDestination(host)
): LookupFunction {
  return outboundPolicyLookup(check);
}
