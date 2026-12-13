import { eq } from 'drizzle-orm';
import type { DrizzleClient } from '@/db/client.js';
import { proxyAdditionalSecureLinks } from '@/db/schema/proxy-additional-secure-links.js';
import type { NginxRouteContext } from '@/services/config-validator.service.js';
import { upstreamEndpoint } from './route-nginx-context.js';
import { secureLinkLoopbackAddress } from './secure-link-loopback.js';

interface StoredRoute {
  id: string;
  domainNames: string[];
  sslCertificateId?: string | null;
  internalCertificateId?: string | null;
  forwardHost?: string | null;
  forwardPort?: number | null;
  secureLinkLoopbackSlot?: number | null;
  secureLinkListenerPort?: number | null;
}

/**
 * What the raw config of a stored route may name of its own. Raw configs start from the rendered config, so they
 * name the route's certificate files, its Secure Link sockets, loopback endpoints and the legacy 127.0.0.1 listeners.
 */
export async function rawRouteContext(db: DrizzleClient, route: StoredRoute): Promise<NginxRouteContext> {
  const links =
    typeof db.select === 'function' && (db.query as { proxyAdditionalSecureLinks?: unknown }).proxyAdditionalSecureLinks
      ? await db
          .select({
            id: proxyAdditionalSecureLinks.id,
            loopbackSlot: proxyAdditionalSecureLinks.loopbackSlot,
            listenerPort: proxyAdditionalSecureLinks.listenerPort,
          })
          .from(proxyAdditionalSecureLinks)
          .where(eq(proxyAdditionalSecureLinks.proxyHostId, route.id))
      : [];
  return {
    id: route.id,
    domainNames: route.domainNames,
    certificateIds: [
      ...(route.sslCertificateId ? [route.sslCertificateId] : []),
      ...(route.internalCertificateId ? [`internal-${route.internalCertificateId}`] : []),
    ],
    secureLinkIds: [route.id, ...links.map((link) => link.id)],
    ownUpstreams: [
      ...upstreamEndpoint(route.forwardHost, route.forwardPort),
      ...upstreamEndpoint('127.0.0.1', route.secureLinkListenerPort),
      ...[secureLinkLoopbackAddress(route.secureLinkLoopbackSlot)].filter((value): value is string => Boolean(value)),
      ...links.flatMap((link) => [
        ...upstreamEndpoint('127.0.0.1', link.listenerPort),
        ...[secureLinkLoopbackAddress(link.loopbackSlot)].filter((value): value is string => Boolean(value)),
      ]),
    ],
  };
}
