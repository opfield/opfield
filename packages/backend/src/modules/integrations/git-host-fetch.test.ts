// The schema barrel first, in its production order: the per-table modules import each other circularly.
import '@/db/schema/index.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/types.js';
import { fetchGitHost } from './git-host-fetch.js';
import { IntegrationsService } from './integrations.service.js';

const MiB = 1024 * 1024;

/** A stand-in Git host on a local port; records how many body bytes it managed to send. */
async function gitHost(handler: (req: IncomingMessage, res: ServerResponse, sent: { bytes: number }) => void) {
  const sent = { bytes: 0 };
  const server: Server = createServer((req, res) => handler(req, res, sent));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, sent };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** Writes 64 KiB chunks for as long as the client reads them. */
function endlessBody(res: ServerResponse, sent: { bytes: number }) {
  const chunk = Buffer.alloc(64 * 1024, 'a');
  res.writeHead(200, { 'content-type': 'application/json' });
  const pump = () => {
    while (!res.destroyed) {
      sent.bytes += chunk.length;
      if (!res.write(chunk)) {
        res.once('drain', pump);
        return;
      }
    }
  };
  res.on('close', () => res.removeAllListeners('drain'));
  pump();
}

describe('Git host answers', () => {
  it('cuts an endless answer off at the byte cap and keeps memory bounded', async () => {
    const host = await gitHost((_req, res, sent) => endlessBody(res, sent));
    const before = process.memoryUsage().rss;

    await expect(fetchGitHost(`${host.origin}/user`, {}, { maxBytes: 4 * MiB })).rejects.toMatchObject({
      statusCode: 502,
      code: 'GIT_HOST_RESPONSE_TOO_LARGE',
    });

    // The host could only push what fits in the cap plus socket buffers before the reader hung up.
    expect(host.sent.bytes).toBeLessThan(64 * MiB);
    expect(process.memoryUsage().rss - before).toBeLessThan(128 * MiB);
  });

  it('refuses an answer that declares more than the cap before reading it', async () => {
    const host = await gitHost((_req, res) => {
      res.writeHead(200, { 'content-length': String(32 * MiB) });
      res.write('x'.repeat(1024));
    });

    await expect(fetchGitHost(`${host.origin}/user`, {}, { maxBytes: MiB })).rejects.toMatchObject({
      code: 'GIT_HOST_RESPONSE_TOO_LARGE',
    });
  });

  it('gives up on a host that never answers, or never finishes its answer', async () => {
    const silent = await gitHost(() => {
      /* never answers */
    });
    const stalled = await gitHost((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"login":');
    });

    for (const origin of [silent.origin, stalled.origin]) {
      const started = Date.now();
      await expect(fetchGitHost(`${origin}/user`, {}, { timeoutMs: 300 })).rejects.toMatchObject({
        statusCode: 504,
        code: 'GIT_HOST_TIMEOUT',
      });
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  });

  it('passes an ordinary answer through with its status and headers', async () => {
    const host = await gitHost((req, res) => {
      if (req.url === '/empty') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json', 'x-oauth-scopes': 'repo' });
      res.end(JSON.stringify({ message: 'Not Found' }));
    });

    const response = await fetchGitHost(`${host.origin}/repos/acme/app`);
    expect(response.status).toBe(404);
    expect(response.headers.get('x-oauth-scopes')).toBe('repo');
    await expect(response.json()).resolves.toEqual({ message: 'Not Found' });
    expect((await fetchGitHost(`${host.origin}/empty`)).status).toBe(204);
  });
});

describe('GitHub and Git connector requests', () => {
  const user = { id: 'user-1', scopes: ['integrations:git:repo:read'] } as unknown as User;

  it('cut an endless GitHub API answer off at the cap', async () => {
    const host = await gitHost((_req, res, sent) => endlessBody(res, sent));
    const instance = Object.create(IntegrationsService.prototype) as {
      githubConnectorRequest(connector: unknown, token: string, path: string): Promise<Response>;
    };

    await expect(
      instance.githubConnectorRequest({ baseUrl: host.origin }, 'token', '/repos/acme/app')
    ).rejects.toMatchObject({ code: 'GIT_HOST_RESPONSE_TOO_LARGE' });
    expect(host.sent.bytes).toBeLessThan(96 * MiB);
  });

  it('refuse a reference advertisement past 1 MiB without reading it all', async () => {
    const host = await gitHost((_req, res, sent) => endlessBody(res, sent));
    const instance = Object.create(IntegrationsService.prototype) as IntegrationsService;
    Object.assign(instance, {
      resolveGitRepository: vi.fn(async () => ({
        connector: { id: 'c-1' },
        repositoryUrl: `${host.origin}/acme/app.git`,
        username: 'git',
        token: 't',
      })),
    });

    await expect(
      instance.gitListRemoteRefs(user, { connectorId: 'c-1', repositoryUrl: `${host.origin}/acme/app.git` })
    ).rejects.toMatchObject({ statusCode: 413, code: 'GIT_REFS_TOO_LARGE' });
    expect(host.sent.bytes).toBeLessThan(64 * MiB);
  });
});
