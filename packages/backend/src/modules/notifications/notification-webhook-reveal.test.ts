import 'reflect-metadata';
// The schema barrel first: loading a service alone enters the schema import cycle mid-way.
import '@/db/schema/index.js';
import { OpenAPIHono } from '@hono/zod-openapi';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { errorHandler } from '@/middleware/error-handler.js';
import { executeNotificationTool } from '@/modules/ai/ai.notification-tools.js';
import type { AppEnv, User } from '@/types.js';
import { NotificationWebhookService, redactWebhookUrl } from './notification-webhook.service.js';
import { webhookSecretRevealer } from './notification-webhook-reveal.js';

const scopes = vi.hoisted(() => ({ current: [] as string[] }));

vi.mock('@/modules/auth/auth.middleware.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/auth/auth.middleware.js')>()),
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('user', { id: 'user-1', scopes: scopes.current });
    c.set('effectiveScopes', scopes.current);
    await next();
  },
}));

const { webhookRoutes } = await import('./notification-webhook.routes.js');

const WEBHOOK = '44444444-4444-4444-8444-444444444444';
const OTHER_WEBHOOK = '55555555-5555-4555-8555-555555555555';
const URL = 'https://hooks.example.test/services/T000/B000/secret-path';

/** The service's own redaction, with the row in memory. */
const webhooks = {
  getById: vi.fn(async (id: string, options: { revealUrl?: (webhookId: string) => boolean }) => ({
    id,
    url: options.revealUrl?.(id) ? URL : redactWebhookUrl(URL),
  })),
};

async function restUrl(granted: string[]) {
  scopes.current = granted;
  container.registerInstance(NotificationWebhookService, webhooks as unknown as NotificationWebhookService);
  const app = new OpenAPIHono<AppEnv>();
  app.onError(errorHandler);
  app.route('/', webhookRoutes);
  const response = await app.request(`/${WEBHOOK}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: { url: string } }).data.url;
}

async function toolUrl(granted: string[]) {
  const user = { id: 'user-1', scopes: granted } as unknown as User;
  const result = (await executeNotificationTool(
    { notifWebhookService: webhooks as unknown as NotificationWebhookService },
    user,
    'manage_notifications',
    { operation: 'webhook_get', webhookId: WEBHOOK }
  )) as { url: string };
  return result.url;
}

describe('webhook URL in REST and in the assistant tools', () => {
  afterEach(() => {
    container.clearInstances();
    vi.clearAllMocks();
  });

  it.each([
    ['broad manage', ['notifications:webhooks:view', 'notifications:webhooks:manage'], URL],
    ['manage on this webhook', ['notifications:webhooks:view', `notifications:webhooks:manage:${WEBHOOK}`], URL],
    [
      'manage on another webhook',
      ['notifications:webhooks:view', `notifications:webhooks:manage:${OTHER_WEBHOOK}`],
      redactWebhookUrl(URL),
    ],
    ['view only', ['notifications:webhooks:view'], redactWebhookUrl(URL)],
  ])('is the same for %s', async (_label, granted, expected) => {
    expect(await restUrl(granted)).toBe(expected);
    expect(await toolUrl(granted)).toBe(expected);
  });

  it('reveals a delivery without a webhook only to broad manage', () => {
    expect(webhookSecretRevealer(['notifications:webhooks:manage'])(null)).toBe(true);
    expect(webhookSecretRevealer([`notifications:webhooks:manage:${WEBHOOK}`])(null)).toBe(false);
    expect(webhookSecretRevealer([`notifications:webhooks:manage:${WEBHOOK}`])(WEBHOOK)).toBe(true);
  });
});
