import { describe, expect, it } from 'vitest';
import { NotificationAlertRuleService } from './notification-alert-rule.service.js';
import { NotificationEvaluatorService } from './notification-evaluator.service.js';
import { renderNotificationTemplate, TEMPLATE_RENDER_TIME_LIMIT_MS } from './notification-template-renderer.js';
import {
  assertNotificationTemplateAccepted,
  buildSampleEvent,
  buildTemplateContext,
  PRESET_MAP,
  renderTemplate,
  renderTemplatePreview,
} from './notification-templates.js';
import { NotificationWebhookService } from './notification-webhook.service.js';

const RECURSIVE_PARTIAL =
  '{{#*inline "f"}}{{#if n}}{{> f n=(math n "-" 1)}}{{> f n=(math n "-" 1)}}{{/if}}{{/inline}}{{> f n=45}}';
const NESTED_EACH = `${'{{#each @root}}'.repeat(10)}x${'{{/each}}'.repeat(10)}`;

const sampleContext = () => buildTemplateContext(buildSampleEvent(), 'https://opfield.example.test');

describe('notification templates in the template worker', () => {
  it('renders presets with the severity and duration values templates use', async () => {
    const context = sampleContext();
    const discord = await renderTemplatePreview(PRESET_MAP.get('discord')!.bodyTemplate, context);
    expect(JSON.parse(discord).embeds[0]).toMatchObject({
      title: '\u26A0\uFE0F CPU High on docker-01',
      color: expect.any(Number),
    });
    const json = JSON.parse(await renderTemplate(PRESET_MAP.get('json')!.bodyTemplate, context));
    expect(json.alert.severity).toMatchObject({ value: 'warning', emoji: '\u26A0\uFE0F' });
    expect(json.opfield).toEqual({ url: 'https://opfield.example.test' });
  });

  it('refuses partials and inline partials at preview and at save', async () => {
    const context = sampleContext();
    for (const template of [RECURSIVE_PARTIAL, '{{> header}}', '{{#> layout}}x{{/layout}}']) {
      await expect(renderTemplatePreview(template, context)).rejects.toMatchObject({
        statusCode: 400,
        code: 'TEMPLATE_UNSUPPORTED',
      });
      await expect(assertNotificationTemplateAccepted(template)).rejects.toMatchObject({
        code: 'TEMPLATE_UNSUPPORTED',
      });
    }
    const webhooks = new NotificationWebhookService({} as never, {} as never, {} as never);
    await expect(
      webhooks.create(
        { name: 'x', url: 'https://hooks.example.test/x', bodyTemplate: RECURSIVE_PARTIAL } as never,
        'user-1'
      )
    ).rejects.toMatchObject({ code: 'TEMPLATE_UNSUPPORTED' });
    const rules = new NotificationAlertRuleService({} as never, {} as never);
    await expect(
      rules.create({ name: 'x', messageTemplate: RECURSIVE_PARTIAL } as never, 'user-1')
    ).rejects.toMatchObject({ code: 'TEMPLATE_UNSUPPORTED' });
  });

  it('keeps a template that does not parse, as deliveries did before', async () => {
    const context = sampleContext();
    expect(await renderTemplatePreview('{{#if}}', context)).toBe(JSON.stringify(context));
    await expect(assertNotificationTemplateAccepted('{{#if}}')).resolves.toBeUndefined();
  });

  it('stops a webhook template past its time budget while the backend keeps serving', async () => {
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 10);
    const startedAt = performance.now();
    const outcome = await renderNotificationTemplate(NESTED_EACH, sampleContext());
    clearInterval(ticker);
    expect(outcome).toMatchObject({ ok: false, reason: 'limit' });
    expect(performance.now() - startedAt).toBeLessThan(TEMPLATE_RENDER_TIME_LIMIT_MS + 5_000);
    expect(ticks).toBeGreaterThan(5);

    await expect(renderTemplatePreview(NESTED_EACH, sampleContext())).rejects.toMatchObject({
      statusCode: 400,
      code: 'TEMPLATE_RENDER_LIMIT',
    });
    const context = sampleContext();
    expect(await renderTemplate(NESTED_EACH, context)).toBe(JSON.stringify(context));
    // The next render gets a fresh worker.
    expect(await renderTemplate('{{alert.name}}', context)).toBe('CPU High');
  });

  it('keeps a render that finished in time while this thread was busy past the budget', async () => {
    const context = sampleContext();
    expect(await renderTemplate('{{alert.name}}', context)).toBe('CPU High');
    const pending = renderNotificationTemplate('{{alert.name}}', context);
    const busyUntil = performance.now() + TEMPLATE_RENDER_TIME_LIMIT_MS * 2;
    while (performance.now() < busyUntil) {
      /* the main loop is blocked; the worker renders meanwhile */
    }

    await expect(pending).resolves.toEqual({ ok: true, rendered: 'CPU High' });
  });

  it('stops an alert rule message template past its time budget', async () => {
    await expect(assertNotificationTemplateAccepted(NESTED_EACH)).rejects.toMatchObject({
      code: 'TEMPLATE_RENDER_LIMIT',
    });
    const evaluator = new NotificationEvaluatorService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined as never,
      {} as never
    );
    const rule = { id: 'rule-1', name: 'Disk', severity: 'warning', messageTemplate: NESTED_EACH };
    const event = await (evaluator as any).buildFiredEvent(rule, 'node', 'n1', 'node-1', {});
    expect(JSON.parse(event.message)).toMatchObject({ alert: { name: 'Disk' } });
  });

  it('refuses a rendered template over 1 MiB', async () => {
    const outcome = await renderNotificationTemplate('{{big}}{{big}}', { big: 'x'.repeat(600 * 1024) });
    expect(outcome).toMatchObject({ ok: false, reason: 'limit' });
    expect(await renderNotificationTemplate('{{big}}', { big: 'x'.repeat(600 * 1024) })).toMatchObject({ ok: true });
  });
});
