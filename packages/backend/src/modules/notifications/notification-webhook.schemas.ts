import { z } from 'zod';
import { queryFlag } from '@/lib/query-flag.js';

export const WebhookListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  enabled: z.preprocess(queryFlag, z.boolean().optional()),
  search: z.string().optional(),
  /** Only the webhooks in this folder (not its subfolders). */
  folderId: z.string().uuid().optional(),
});

export type WebhookListQuery = z.infer<typeof WebhookListQuerySchema>;

const groupAlerts = z
  .boolean()
  .describe(
    'Group alert notifications: alerts of one rule in one state (fired or resolved) that come within groupWaitSeconds of each other go out as one message. Default false.'
  );
const groupWaitSeconds = z
  .number()
  .int()
  .min(1)
  .max(60)
  .describe(
    'Seconds a group waits after its newest alert for the next one; it waits at most 5 times this after its first alert. Default 3.'
  );
const groupMaxAlerts = z
  .number()
  .int()
  .min(1)
  .max(50)
  .describe(
    "Most alerts in one grouped message; a message is also cut to the receiver's length limits, and the rest go in the next one. Default 15."
  );

export const CreateWebhookSchema = z.object({
  name: z.string().min(1).max(255),
  url: z.string().url().max(2048),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH']).default('POST'),
  enabled: z.boolean().default(true),
  signingSecret: z.string().max(500).optional(),
  signingHeader: z.string().max(100).default('X-Signature-256'),
  templatePreset: z.string().max(50).nullable().optional(),
  bodyTemplate: z.string().max(65536).optional(),
  headers: z.record(z.string(), z.string()).default({}),
  groupAlerts: groupAlerts.default(false),
  groupWaitSeconds: groupWaitSeconds.default(3),
  groupMaxAlerts: groupMaxAlerts.default(15),
  /** Destination folder (null or omitted: ungrouped); needs notifications:webhooks:manage there. */
  folderId: z.string().uuid().nullable().optional(),
});

export type CreateWebhookInput = z.infer<typeof CreateWebhookSchema>;

export const UpdateWebhookSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  url: z.string().url().max(2048).optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH']).optional(),
  enabled: z.boolean().optional(),
  signingSecret: z.string().max(500).nullable().optional(),
  signingHeader: z.string().max(100).optional(),
  templatePreset: z.string().max(50).nullable().optional(),
  bodyTemplate: z.string().max(65536).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  groupAlerts: groupAlerts.optional(),
  groupWaitSeconds: groupWaitSeconds.optional(),
  groupMaxAlerts: groupMaxAlerts.optional(),
});

export type UpdateWebhookInput = z.infer<typeof UpdateWebhookSchema>;
