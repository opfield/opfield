import { hasScope } from '@/lib/permissions.js';
import { AppError } from '@/middleware/error-handler.js';

/**
 * A relay joins the system Relay Pool when it enrolls, and placement may route other nodes' tunnels through it. Every
 * other Relay Pool action needs admin:system, so creating a relay node (REST, MCP, the assistant, hosting), or a new
 * enrollment token for one, needs it too.
 */
export function assertRelayNodeAuthority(scopes: string[], type: string | null | undefined): void {
  if (type === 'relay' && !hasScope(scopes, 'admin:system')) {
    throw new AppError(403, 'FORBIDDEN', 'Adding a relay to the Relay Pool requires admin:system', {
      requiredScope: 'admin:system',
    });
  }
}
