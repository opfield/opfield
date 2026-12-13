import { container } from '@/container.js';
import { createChildLogger } from '@/lib/logger.js';
import { GrpcIdentityService } from '@/services/grpc-identity.service.js';
import type { OpfieldCommand } from './generated/types.js';

const logger = createChildLogger('ControlPlanePins');

/**
 * Advertised by daemons that pin the identity of Opfield's gRPC listener. They get the set in their enrollment answer
 * and after every registration; a daemon that holds none (enrolled before) takes the first set once over its verified
 * session, and from then on accepts only sessions presenting a pinned identity. Daemons without it are accepted as
 * before.
 */
export const CONTROL_PLANE_PINS_CAPABILITY = 'control_plane_pins_v1';

type IdentitySource = Pick<GrpcIdentityService, 'getControlPlaneSpkiSet'>;

/** The identities daemons pin; empty when they cannot be read (daemons then keep what they hold). */
export async function controlPlanePinSet(identity?: IdentitySource): Promise<string[]> {
  try {
    return await (identity ?? container.resolve(GrpcIdentityService)).getControlPlaneSpkiSet();
  } catch (error) {
    logger.warn('Could not read the identity of the gRPC listener for daemons to pin', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** Sends the identities to a daemon that registered with the capability; reports whether it sent them. */
export async function sendControlPlanePins(
  stream: { write(command: OpfieldCommand): unknown },
  capabilities: readonly string[] | undefined,
  identity?: IdentitySource
): Promise<boolean> {
  if (!capabilities?.includes(CONTROL_PLANE_PINS_CAPABILITY)) return false;
  const spkiSha256 = await controlPlanePinSet(identity);
  if (!spkiSha256.length) return false;
  stream.write({ commandId: '', setControlPlanePins: { spkiSha256 } });
  return true;
}
