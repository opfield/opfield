import 'reflect-metadata';
import { OpenAPIHono } from '@hono/zod-openapi';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container, TOKENS } from '@/container.js';
import { errorHandler } from '@/middleware/error-handler.js';
import { CryptoService } from '@/services/crypto.service.js';
import type { AppEnv } from '@/types.js';
import { registerDockerDeploymentRoutes } from './docker-deployment.routes.js';
import { DockerDeploymentService } from './docker-deployment.service.js';
import { DockerSecretService } from './docker-secret.service.js';
import { DockerWebhookService } from './docker-webhook.service.js';
import { hashWebhookToken, revealWebhookToken, sealWebhookToken } from './docker-webhook-token.js';

const NODE = '11111111-1111-4111-8111-111111111111';
const DEPLOYMENT = '22222222-2222-4222-8222-222222222222';
const SAVED = { image: 'registry.example.com/app:1.0', command: undefined, env: { MODE: 'prod' } };

function app(scopes: string[], impersonating = false) {
  const router = new OpenAPIHono<AppEnv>();
  router.onError(errorHandler);
  router.use('*', async (c, next) => {
    c.set('user', { id: 'user-1', scopes } as never);
    c.set('effectiveScopes', scopes);
    if (impersonating) c.set('impersonation', { actorUserId: 'admin-1' } as never);
    await next();
  });
  registerDockerDeploymentRoutes(router);
  return router;
}

function registerService() {
  const deployment = { id: DEPLOYMENT, desiredConfig: SAVED, webhook: { token: 'webhook-token' } };
  const service = {
    get: vi.fn().mockResolvedValue(deployment),
    deploy: vi.fn().mockResolvedValue(deployment),
    update: vi.fn().mockResolvedValue(deployment),
    getWebhook: vi.fn().mockResolvedValue({ id: 'webhook-1', token: 'webhook-token' }),
    regenerateWebhook: vi.fn().mockResolvedValue({ id: 'webhook-1', token: 'new-token' }),
  };
  container.registerInstance(DockerDeploymentService, service as never);
  container.registerInstance(TOKENS.DrizzleClient, {} as never);
  return service;
}

const send = (router: OpenAPIHono<AppEnv>, method: string, path: string, body?: unknown) =>
  router.request(`/nodes/${NODE}/deployments/${DEPLOYMENT}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

afterEach(() => container.reset());

describe('deployment changes that expose env and secrets', () => {
  it('lets an operator with manage roll out the saved configuration, but not another image or env', async () => {
    const service = registerService();
    const router = app([`docker:containers:manage:${NODE}/${DEPLOYMENT}`]);

    expect((await send(router, 'POST', '/deploy', {})).status).toBe(200);
    expect((await send(router, 'POST', '/deploy', { image: 'attacker/app:latest' })).status).toBe(403);
    expect((await send(router, 'POST', '/deploy', { tag: 'other' })).status).toBe(403);
    expect((await send(router, 'POST', '/deploy', { env: { MODE: 'debug' } })).status).toBe(403);
    expect(service.deploy).toHaveBeenCalledOnce();
  });

  it('lets an editor save unchanged execution fields, but not change the image or command', async () => {
    const service = registerService();
    const router = app([`docker:containers:edit:${NODE}/${DEPLOYMENT}`]);

    const unchanged = { desiredConfig: { image: SAVED.image, command: [], user: '', labels: { team: 'a' } } };
    expect((await send(router, 'PUT', '', unchanged)).status).toBe(200);
    expect((await send(router, 'PUT', '', { desiredConfig: { image: 'attacker/app:latest' } })).status).toBe(403);
    expect((await send(router, 'PUT', '', { desiredConfig: { command: ['sh', '-c', 'env'] } })).status).toBe(403);
    expect(service.update).toHaveBeenCalledOnce();
  });

  it('accepts an image change with environment and secrets on the deployment, without docker:images:pull', async () => {
    const service = registerService();
    const router = app([
      `docker:containers:manage:${NODE}/${DEPLOYMENT}`,
      `docker:containers:edit:${NODE}/${DEPLOYMENT}`,
      `docker:containers:environment:${NODE}/${DEPLOYMENT}`,
      `docker:containers:secrets:${NODE}/${DEPLOYMENT}`,
    ]);

    expect((await send(router, 'POST', '/deploy', { image: 'registry.example.com/app:2.0' })).status).toBe(200);
    expect(service.deploy).toHaveBeenCalledOnce();
  });
});

describe('deployment webhook token under impersonation', () => {
  it('hides the token and refuses to mint a new one', async () => {
    const service = registerService();
    const router = app([`docker:containers:webhooks:${NODE}/${DEPLOYMENT}`], true);

    const get = await send(router, 'GET', '/webhook');
    expect(get.status).toBe(200);
    expect(await get.json()).toMatchObject({ data: { id: 'webhook-1', token: null } });
    expect((await send(router, 'POST', '/webhook/regenerate')).status).toBe(403);
    expect(service.regenerateWebhook).not.toHaveBeenCalled();
  });
});

describe('deployment webhook token storage', () => {
  it('shows the stored URL token again, stores a rotated one hashed and encrypted, and flags a hash-only webhook', async () => {
    container.registerInstance(CryptoService, new CryptoService('ab'.repeat(32)));
    const service = registerService();
    const TOKEN = '33333333-3333-4333-8333-333333333333';
    service.getWebhook.mockResolvedValue({ id: 'webhook-1', ...sealWebhookToken(TOKEN) });
    const patches: Array<Record<string, unknown>> = [];
    const db = {
      update: () => ({
        set: (patch: Record<string, unknown>) => {
          patches.push(patch);
          return { where: async () => undefined };
        },
      }),
    };
    container.registerInstance(
      DockerWebhookService,
      new (DockerWebhookService as unknown as new (...args: unknown[]) => DockerWebhookService)(
        db,
        ...Array(6).fill({})
      )
    );
    const router = app([`docker:containers:webhooks:${NODE}/${DEPLOYMENT}`]);

    const read = (await (await send(router, 'GET', '/webhook')).json()) as { data: unknown };
    expect(read.data).toEqual({ id: 'webhook-1', token: TOKEN, tokenLost: false });

    const rotated = (await (await send(router, 'POST', '/webhook/regenerate')).json()) as { data: unknown };
    expect(rotated.data).toEqual({ id: 'webhook-1', token: 'new-token', tokenLost: false });
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ tokenHash: hashWebhookToken('new-token'), token: null });
    expect(revealWebhookToken(patches[0]!)).toBe('new-token');

    service.getWebhook.mockResolvedValue({ id: 'webhook-1', token: null, tokenHash: hashWebhookToken(TOKEN) });
    const lost = (await (await send(router, 'GET', '/webhook')).json()) as { data: unknown };
    expect(lost.data).toEqual({ id: 'webhook-1', token: null, tokenLost: true });
  });
});

describe('deployment secrets that alter what the deployment runs', () => {
  function registerSecrets() {
    const secrets = {
      list: vi.fn(async () => [{ id: 'secret-1', key: 'JAVA_TOOL_OPTIONS', value: '-Xmx1g' }]),
      create: vi.fn(async () => ({ id: 'secret-2' })),
      update: vi.fn(async () => ({ id: 'secret-1' })),
      delete: vi.fn(async () => undefined),
    };
    container.registerInstance(DockerSecretService, secrets as never);
    return secrets;
  }
  const secretsScope = `docker:containers:secrets:${NODE}/${DEPLOYMENT}`;

  it('refuses a new loader variable secret or value without the console scope, and allows it with it', async () => {
    registerService();
    const secrets = registerSecrets();
    const router = app([secretsScope]);

    expect((await send(router, 'POST', '/secrets', { key: 'LD_PRELOAD', value: '/tmp/x.so' })).status).toBe(403);
    expect((await send(router, 'PUT', '/secrets/secret-1', { value: '-javaagent:/tmp/x.jar' })).status).toBe(403);
    expect(secrets.create).not.toHaveBeenCalled();
    expect(secrets.update).not.toHaveBeenCalled();

    expect((await send(router, 'PUT', '/secrets/secret-1', { value: '-Xmx1g' })).status).toBe(200);
    expect((await send(router, 'DELETE', '/secrets/secret-1')).status).toBe(200);
    const consoleRouter = app([secretsScope, `docker:containers:console:${NODE}/${DEPLOYMENT}`]);
    expect((await send(consoleRouter, 'POST', '/secrets', { key: 'LD_PRELOAD', value: '/tmp/x.so' })).status).toBe(201);
  });

  it('refuses a secret change on a deployment that mounts host paths without the mounts scope', async () => {
    const service = registerService();
    service.get.mockResolvedValue({
      id: DEPLOYMENT,
      desiredConfig: { ...SAVED, mounts: [{ hostPath: '/srv/data', containerPath: '/data' }] },
    });
    const secrets = registerSecrets();

    expect((await send(app([secretsScope]), 'POST', '/secrets', { key: 'API_KEY', value: 'k' })).status).toBe(403);
    expect(secrets.create).not.toHaveBeenCalled();
  });
});
