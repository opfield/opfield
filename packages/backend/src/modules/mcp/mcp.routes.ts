import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { container } from '@/container.js';
import type { AppEnv } from '@/types.js';
import { buildMcpAccessInstructions, isMcpInitializeRequest } from './mcp-access.js';
import { mcpAuthMiddleware } from './mcp-auth.middleware.js';
import { createMcpServer } from './mcp-server.factory.js';
import { BoundedSessionMap } from './mcp-session-cache.js';
import { McpSettingsService } from './mcp-settings.service.js';

export const mcpRoutes = new Hono<AppEnv>();
const MCP_ROUTE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
/** Issued session ids: bounded in total and per token, the least recently used dropped first, expired by a timer. */
const MCP_ROUTE_SESSIONS_MAX = 10_000;
const MCP_ROUTE_SESSIONS_PER_TOKEN_MAX = 256;
const MCP_SESSION_KEY_SEPARATOR = ':session:';
const issuedMcpSessions = new BoundedSessionMap<true>({
  ttlMs: MCP_ROUTE_SESSION_TTL_MS,
  maxEntries: MCP_ROUTE_SESSIONS_MAX,
  maxPerGroup: MCP_ROUTE_SESSIONS_PER_TOKEN_MAX,
  groupOf: (key) => key.slice(0, Math.max(0, key.indexOf(MCP_SESSION_KEY_SEPARATOR))),
});

function mcpSessionIdFromRequest(request: Request): string | undefined {
  const value = request.headers.get('mcp-session-id')?.trim();
  return value || undefined;
}

function mcpRouteAuthKey(auth: { tokenId: string; tokenPrefix: string; authType?: string; clientId?: string }): string {
  return [auth.authType ?? 'unknown', auth.tokenId || auth.tokenPrefix || 'token', auth.clientId ?? 'client'].join(':');
}

function mcpRouteSessionKey(authKey: string, sessionId: string): string {
  return `${authKey}${MCP_SESSION_KEY_SEPARATOR}${sessionId}`;
}

function acceptedMcpSessionId(authKey: string, request: Request): string | undefined {
  const sessionId = mcpSessionIdFromRequest(request);
  if (!sessionId) return undefined;
  // A read counts as use: the session stays for another TTL.
  return issuedMcpSessions.get(mcpRouteSessionKey(authKey, sessionId)) ? sessionId : undefined;
}

function rememberIssuedMcpSession(authKey: string, sessionId: string): void {
  issuedMcpSessions.set(mcpRouteSessionKey(authKey, sessionId), true);
}

function withMcpSessionHeader(response: Response, sessionId: string): Response {
  const headers = new Headers(response.headers);
  headers.set('mcp-session-id', sessionId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function methodNotAllowed() {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32601,
        message: 'Method not allowed for stateless MCP; use POST',
      },
    }),
    {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

mcpRoutes.use('*', async (c, next) => {
  const config = await container.resolve(McpSettingsService).getConfig();
  if (!config.serverEnabled) {
    throw new HTTPException(404, { message: 'MCP server is disabled' });
  }
  c.set('mcpExtendedCompatibility', config.extendedCompatibility);
  await next();
});

mcpRoutes.use('*', mcpAuthMiddleware);

mcpRoutes.post('/', async (c) => {
  const user = c.get('user');
  const scopes = c.get('effectiveScopes');
  const auth = c.get('mcpAuth');
  if (!user || !scopes || !auth) {
    return c.json({ message: 'MCP authentication context missing' }, 500);
  }

  const authKey = mcpRouteAuthKey(auth);
  const requestedMcpSessionId = mcpSessionIdFromRequest(c.req.raw);
  const incomingMcpSessionId = acceptedMcpSessionId(authKey, c.req.raw);
  const responseMcpSessionId = incomingMcpSessionId ?? randomUUID();
  const handlerMcpSessionId = incomingMcpSessionId ?? (requestedMcpSessionId ? responseMcpSessionId : undefined);
  rememberIssuedMcpSession(authKey, responseMcpSessionId);
  // Instructions are only sent in the initialize result, so the access summary is built only then.
  const accessInstructions = (await isMcpInitializeRequest(c.req.raw))
    ? await buildMcpAccessInstructions(scopes)
    : undefined;
  const { server, transport } = createMcpServer({
    user,
    scopes,
    tokenId: auth.tokenId,
    tokenPrefix: auth.tokenPrefix,
    mcpSessionId: handlerMcpSessionId,
    issuedMcpSessionId: responseMcpSessionId,
    authType: auth.authType,
    clientId: auth.clientId,
    eagerToolListing: c.get('mcpExtendedCompatibility') ?? true,
    accessInstructions,
  });

  await server.connect(transport);
  return withMcpSessionHeader(await transport.handleRequest(c.req.raw), responseMcpSessionId);
});

mcpRoutes.get('/', () => methodNotAllowed());
mcpRoutes.delete('/', () => methodNotAllowed());
