import { formatHostPort } from '@/lib/network-endpoint.js';
import { upstreamHostRefusal } from '@/lib/upstream-target-policy.js';
import { AppError } from '@/middleware/error-handler.js';
import type { NginxRouteContext } from '@/services/config-validator.service.js';
import type { ProxyHostConfig } from '@/services/nginx-config-generator.service.js';

function socketLinkId(path: string | undefined): string[] {
  const id = path ? /\/([0-9a-fA-F-]{36})\.sock$/.exec(path)?.[1] : undefined;
  return id ? [id.toLowerCase()] : [];
}

export function upstreamEndpoint(host: string | null | undefined, port: number | null | undefined): string[] {
  return host && port ? [formatHostPort(host, port)] : [];
}

/**
 * What a custom template rendered for this route may name of its own: its domains, certificate files, cache, Secure
 * Links and the upstreams stored with the route and its Additional Routes (checked when they were saved).
 */
export function renderedRouteContext(host: ProxyHostConfig): NginxRouteContext {
  const additionalLinks = host.additionalSecureLinks ?? [];
  const additionalRoutes = host.additionalRoutes ?? [];
  return {
    id: host.id,
    domainNames: host.domainNames,
    certificatePaths: [host.sslCertPath, host.sslKeyPath, host.sslChainPath].filter((path): path is string =>
      Boolean(path)
    ),
    secureLinkIds: [
      host.id,
      ...socketLinkId(host.secureLinkSocketPath),
      ...(host.secureLinkSocketPaths ?? []).flatMap(socketLinkId),
      ...additionalLinks.flatMap((link) => [link.id, ...(link.socketPaths ?? []).flatMap(socketLinkId)]),
      ...additionalRoutes.flatMap((route) => [
        route.id,
        ...socketLinkId(route.secureLinkSocketPath),
        ...(route.secureLinkSocketPaths ?? []).flatMap(socketLinkId),
      ]),
    ],
    ownUpstreams: [
      ...upstreamEndpoint(host.forwardHost, host.forwardPort),
      ...additionalRoutes.flatMap((route) => upstreamEndpoint(route.forwardHost, route.forwardPort)),
    ],
  };
}

/** The raw config of a route about to be created: its domains and certificate, nothing stored yet. */
export function newRouteContext(input: {
  domainNames: string[];
  sslCertificateId?: string | null;
  internalCertificateId?: string | null;
}): NginxRouteContext {
  return {
    domainNames: input.domainNames,
    certificateIds: [
      ...(input.sslCertificateId ? [input.sslCertificateId] : []),
      ...(input.internalCertificateId ? [`internal-${input.internalCertificateId}`] : []),
    ],
  };
}

/**
 * Refuses an upstream host a caller without proxy:unrestricted may not set (upstream-target-policy.ts). Only a changed
 * host is checked: a route keeps the target it was saved with.
 */
export function assertUpstreamHostAllowed(host: string | null | undefined, previous?: string | null): void {
  if (!host || host === previous) return;
  const refusal = upstreamHostRefusal(host);
  if (refusal) throw new AppError(400, 'UPSTREAM_NOT_ALLOWED', refusal);
}
