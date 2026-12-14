import { scopeMatcher } from '@/lib/permissions.js';

/**
 * Who sees a webhook's URL, its headers and the payloads of its deliveries in full (they often carry tokens): those
 * who may manage that webhook. REST routes and assistant/MCP tools both decide with this one rule, from the same
 * scopes. A delivery without a webhook is revealed only to broad manage.
 */
export function webhookSecretRevealer(scopes: readonly string[]): (webhookId: string | null) => boolean {
  const holds = scopeMatcher(scopes);
  return (webhookId) =>
    holds('notifications:webhooks:manage') || (!!webhookId && holds(`notifications:webhooks:manage:${webhookId}`));
}
