/**
 * Template context, built-in presets and checks of webhook and alert message templates. Templates render in the
 * template worker (notification-template-renderer.ts).
 */

import { AppError } from '@/middleware/error-handler.js';
import type { Severity } from './notification.constants.js';
import {
  buildDurationTemplateValue,
  buildSeverityTemplateValue,
  type DurationTemplateValue,
  type SeverityTemplateValue,
} from './notification-template-engine.js';
import { renderNotificationTemplate } from './notification-template-renderer.js';

export { formatDurationSeconds } from './notification-template-engine.js';
export { renderTemplate } from './notification-template-renderer.js';

// ── Template Context Builder ──────────────────────────────────────────

export interface NotificationTemplateResource {
  type: string;
  id: string | null;
  key: string;
  name: string;
}

export interface NotificationTemplateContext {
  notification: {
    type: string;
    title: string;
    message: string;
    timestamp: string;
  };
  alert: {
    id: string;
    name: string;
    status: 'firing' | 'resolved';
    severity: SeverityTemplateValue;
  };
  resource: NotificationTemplateResource;
  metric: {
    name: string | null;
    value: number | null;
    threshold: number | null;
    operator: string | null;
    duration: number | null;
  };
  node: {
    id: string | null;
    name: string | null;
  };
  health: {
    status: string | null;
  };
  certificate: {
    days_until_expiry: number | null;
    expiry_date: string | null;
  };
  state: {
    current: string | null;
  };
  event: {
    name: string | null;
  };
  operation: {
    kind: string | null;
    phase: string | null;
    trigger: string | null;
  };
  failure: {
    code: string | null;
  };
  details: Record<string, string | number | boolean | null>;
  fired: {
    at: string | null;
    duration: DurationTemplateValue | null;
  };
  resolution: {
    reason: string | null;
  };
  opfield: {
    url: string;
  };
}

export type NotificationTemplateContextInput = {
  notification?: Partial<NotificationTemplateContext['notification']>;
  alert: {
    id: string;
    name: string;
    status: 'firing' | 'resolved';
    severity: Severity;
  };
  resource: NotificationTemplateResource;
  metric?: Partial<NotificationTemplateContext['metric']>;
  node?: Partial<NotificationTemplateContext['node']>;
  health?: Partial<NotificationTemplateContext['health']>;
  certificate?: Partial<NotificationTemplateContext['certificate']>;
  state?: Partial<NotificationTemplateContext['state']>;
  event?: Partial<NotificationTemplateContext['event']>;
  operation?: Partial<NotificationTemplateContext['operation']>;
  failure?: Partial<NotificationTemplateContext['failure']>;
  details?: Record<string, string | number | boolean | null>;
  /** duration: seconds the alert lasted. */
  fired?: { at?: string | null; duration?: number | null };
  resolution?: Partial<NotificationTemplateContext['resolution']>;
  opfield?: Partial<NotificationTemplateContext['opfield']>;
};

export interface NotificationEvent {
  type: string;
  title: string;
  message: string;
  severity: Severity;
  resource: NotificationTemplateResource;
  context: NotificationTemplateContext;
  timestamp: string;
}

export function buildNotificationTemplateContext(input: NotificationTemplateContextInput): NotificationTemplateContext {
  const timestamp = input.notification?.timestamp ?? new Date().toISOString();
  const severity = buildSeverityTemplateValue(input.alert.severity);
  return {
    notification: {
      type: input.notification?.type ?? '',
      title: input.notification?.title ?? input.alert.name,
      message: input.notification?.message ?? '',
      timestamp,
    },
    alert: {
      id: input.alert.id,
      name: input.alert.name,
      status: input.alert.status,
      severity,
    },
    resource: input.resource,
    metric: {
      name: input.metric?.name ?? null,
      value: input.metric?.value ?? null,
      threshold: input.metric?.threshold ?? null,
      operator: input.metric?.operator ?? null,
      duration: input.metric?.duration ?? null,
    },
    node: {
      id: input.node?.id ?? null,
      name: input.node?.name ?? null,
    },
    health: {
      status: input.health?.status ?? null,
    },
    certificate: {
      days_until_expiry: input.certificate?.days_until_expiry ?? null,
      expiry_date: input.certificate?.expiry_date ?? null,
    },
    state: {
      current: input.state?.current ?? null,
    },
    event: {
      name: input.event?.name ?? null,
    },
    operation: {
      kind: input.operation?.kind ?? null,
      phase: input.operation?.phase ?? null,
      trigger: input.operation?.trigger ?? null,
    },
    failure: {
      code: input.failure?.code ?? null,
    },
    details: input.details ?? {},
    fired: {
      at: input.fired?.at ?? null,
      duration: buildDurationTemplateValue(input.fired?.duration),
    },
    resolution: {
      reason: input.resolution?.reason ?? null,
    },
    opfield: {
      url: input.opfield?.url ?? '',
    },
  };
}

/** Build the full template context from a notification event + the Opfield URL */
export function buildTemplateContext(event: NotificationEvent, opfieldUrl?: string): NotificationTemplateContext {
  return {
    ...event.context,
    // Events queued before 2.12.1 carry no `opfield` key; the dispatcher always passes the URL.
    opfield: { url: opfieldUrl ?? event.context.opfield?.url ?? '' },
  };
}

// ── Presets ────────────────────────────────────────────────────────────

export interface TemplatePreset {
  id: string;
  name: string;
  description: string;
  urlHint: string;
  defaultHeaders: Record<string, string>;
  bodyTemplate: string;
}

export const TEMPLATE_PRESETS: TemplatePreset[] = [
  {
    id: 'discord',
    name: 'Discord',
    description: 'Rich embed notification via Discord webhook URL',
    urlHint: 'https://discord.com/api/webhooks/...',
    defaultHeaders: { 'Content-Type': 'application/json' },
    bodyTemplate: `{
  "embeds": [{
    "title": "{{alert.severity.emoji}} {{notification.title}}",
    "description": "{{notification.message}}",
    "color": {{alert.severity.color}},
    "fields": [
      {"name": "Resource", "value": "{{resource.type}}/{{resource.name}}", "inline": true},
      {"name": "Severity", "value": "{{uppercase alert.severity}}", "inline": true}
    ],
    "timestamp": "{{notification.timestamp}}"
  }]
}`,
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Block Kit message via Slack incoming webhook',
    urlHint: 'https://hooks.slack.com/services/...',
    defaultHeaders: { 'Content-Type': 'application/json' },
    bodyTemplate: `{
  "blocks": [
    {
      "type": "section",
      "text": {
        "type": "mrkdwn",
        "text": "{{alert.severity.emoji}} *[{{uppercase alert.severity}}] {{notification.title}}*\\n{{notification.message}}"
      }
    },
    {
      "type": "context",
      "elements": [
        {"type": "mrkdwn", "text": "*Resource:* {{resource.type}}/{{resource.name}}"},
        {"type": "mrkdwn", "text": "*Time:* {{notification.timestamp}}"}
      ]
    }
  ]
}`,
  },
  {
    id: 'telegram',
    name: 'Telegram',
    description: 'Send message via Telegram Bot API. Set your bot token in the URL and chat_id in the template.',
    urlHint: 'https://api.telegram.org/bot<YOUR_BOT_TOKEN>/sendMessage',
    defaultHeaders: { 'Content-Type': 'application/json' },
    bodyTemplate: `{
  "chat_id": "YOUR_CHAT_ID",
  "text": "{{alert.severity.emoji}} *[{{uppercase alert.severity}}] {{notification.title}}*\\n\\n{{notification.message}}\\n\\n_Resource:_ {{resource.type}}/{{resource.name}}\\n_Time:_ {{notification.timestamp}}",
  "parse_mode": "Markdown",
  "disable_web_page_preview": true
}`,
  },
  {
    id: 'json',
    name: 'JSON',
    description: 'Structured JSON payload suitable for any webhook receiver',
    urlHint: 'https://your-endpoint.example.com/webhook',
    defaultHeaders: { 'Content-Type': 'application/json' },
    bodyTemplate: `{
  "notification": {{{json notification}}},
  "alert": {{{json alert}}},
  "resource": {{{json resource}}},
  "metric": {{{json metric}}},
  "node": {{{json node}}},
  "health": {{{json health}}},
  "certificate": {{{json certificate}}},
  "state": {{{json state}}},
  "event": {{{json event}}},
  "fired": {{{json fired}}},
  "resolution": {{{json resolution}}},
  "opfield": {{{json opfield}}}
}`,
  },
  {
    id: 'plain',
    name: 'Plain Text',
    description: 'Simple text message, suitable for generic HTTP receivers',
    urlHint: 'https://your-endpoint.example.com/webhook',
    defaultHeaders: { 'Content-Type': 'text/plain' },
    bodyTemplate: `[{{uppercase alert.severity}}] {{notification.title}}
{{notification.message}}
Resource: {{resource.type}}/{{resource.name}}
Time: {{notification.timestamp}}`,
  },
];

export const PRESET_MAP = new Map(TEMPLATE_PRESETS.map((p) => [p.id, p]));

// ── Sample Event for Testing ──────────────────────────────────────────

export function buildSampleEvent(): NotificationEvent {
  const timestamp = new Date().toISOString();
  const context = buildNotificationTemplateContext({
    notification: {
      type: 'alert.fired',
      title: 'CPU High on docker-01',
      message: 'CPU usage has exceeded 90% for more than 5 minutes on node docker-01.',
      timestamp,
    },
    alert: {
      id: 'rule-cpu-high',
      name: 'CPU High',
      status: 'firing',
      severity: 'warning',
    },
    resource: {
      type: 'node',
      id: '00000000-0000-0000-0000-000000000001',
      key: '00000000-0000-0000-0000-000000000001',
      name: 'docker-01',
    },
    metric: {
      name: 'cpu',
      value: 92.5,
      threshold: 90,
      operator: '>',
      duration: 300,
    },
    node: {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'docker-01',
    },
    fired: {
      at: timestamp,
      duration: null,
    },
  });
  return {
    type: 'alert.fired',
    title: context.notification.title,
    message: context.notification.message,
    severity: 'warning',
    resource: context.resource,
    context,
    timestamp,
  };
}

/**
 * A trial render, as preview shows it: a template with partials or decorators, or one that runs past the render
 * budget, is refused; a template that does not parse renders as the context's JSON, as its deliveries would.
 */
export async function renderTemplatePreview(template: string, context: object): Promise<string> {
  const outcome = await renderNotificationTemplate(template, context);
  if (outcome.ok) return outcome.rendered;
  if (outcome.reason === 'error') return JSON.stringify(context);
  throw new AppError(
    400,
    outcome.reason === 'unsupported' ? 'TEMPLATE_UNSUPPORTED' : 'TEMPLATE_RENDER_LIMIT',
    outcome.reason === 'unsupported'
      ? outcome.message
      : `The template did not render within the limits: ${outcome.message}`
  );
}

/** Refuse to store a template whose trial render with the sample event preview would refuse. */
export async function assertNotificationTemplateAccepted(
  template: string | null | undefined,
  opfieldUrl?: string
): Promise<void> {
  if (!template) return;
  await renderTemplatePreview(template, buildTemplateContext(buildSampleEvent(), opfieldUrl));
}
