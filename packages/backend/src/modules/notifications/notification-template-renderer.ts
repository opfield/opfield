import { Worker } from 'node:worker_threads';
import { logger } from '@/lib/logger.js';
import { type TemplateRenderOutcome, toTemplateWireContext } from './notification-template-engine.js';

/**
 * Notification templates are written by users and run on every matching alert, so they render in a worker thread of
 * their own with a time budget and a heap limit: a template that loops or grows without end stops that thread, not
 * the backend. Renders run one at a time; the thread starts on the first render and again after it was stopped.
 */
export const TEMPLATE_RENDER_TIME_LIMIT_MS = 250;
const WORKER_START_TIMEOUT_MS = 20_000;
// An alert storm (a node with hundreds of containers going away) queues a render per delivery; renders take
// milliseconds, so the queue drains quickly, and a delivery past the cap goes out as the event's JSON.
const MAX_WAITING_RENDERS = 1024;
const WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 };

export type { TemplateRenderOutcome } from './notification-template-engine.js';

interface RenderJob {
  id: number;
  template: string;
  context: object;
  resolve: (outcome: TemplateRenderOutcome) => void;
}

type WorkerMessage = { ready: true } | { id: number; outcome: TemplateRenderOutcome };

function spawnTemplateWorker(): Worker {
  const options = { name: 'opfield-notification-templates', resourceLimits: WORKER_RESOURCE_LIMITS };
  // The build runs the compiled entry next to this file; development (tsx, tests) registers tsx in the worker first.
  return import.meta.url.endsWith('.ts')
    ? new Worker(
        `import('tsx/esm/api').then(({ register }) => { register(); return import(${JSON.stringify(
          new URL('./notification-template.worker.ts', import.meta.url).href
        )}); });`,
        { ...options, eval: true }
      )
    : new Worker(new URL('./notification-template.worker.js', import.meta.url), options);
}

class TemplateRenderWorker {
  private worker: Worker | null = null;
  private ready = false;
  private startTimer: NodeJS.Timeout | null = null;
  private current: { job: RenderJob; timer: NodeJS.Timeout } | null = null;
  private readonly waiting: RenderJob[] = [];
  private nextId = 1;

  constructor(private readonly timeLimitMs: number) {}

  render(template: string, context: object): Promise<TemplateRenderOutcome> {
    if (this.waiting.length >= MAX_WAITING_RENDERS) {
      return Promise.resolve({ ok: false, reason: 'limit', message: 'Too many notification templates wait to render' });
    }
    let wire: object;
    try {
      wire = toTemplateWireContext(context);
    } catch (err) {
      return Promise.resolve({ ok: false, reason: 'error', message: err instanceof Error ? err.message : String(err) });
    }
    return new Promise((resolve) => {
      this.waiting.push({ id: this.nextId++, template, context: wire, resolve });
      this.next();
    });
  }

  private next(): void {
    if (this.current || this.waiting.length === 0) return;
    if (!this.worker) {
      this.start();
      return;
    }
    if (!this.ready) return;
    const job = this.waiting.shift() as RenderJob;
    // The budget timer runs on this thread's event loop. When the loop was busy past the budget, the timer fires as
    // soon as it is free, possibly before the reply the worker already sent is read: decide one turn later, after the
    // replies waiting on the loop were handled, so a render that finished in time is not taken for a runaway one.
    const timer = setTimeout(
      () =>
        setImmediate(() => {
          if (this.current?.job === job) {
            this.stopWorker(`The template did not finish rendering within ${this.timeLimitMs} ms`);
          }
        }),
      this.timeLimitMs
    );
    this.current = { job, timer };
    this.worker.postMessage({ id: job.id, template: job.template, context: job.context });
  }

  private start(): void {
    let worker: Worker;
    try {
      worker = spawnTemplateWorker();
    } catch (err) {
      this.failWaiting(`The template worker did not start: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.worker = worker;
    this.ready = false;
    worker.unref();
    this.startTimer = setTimeout(
      () => this.stopWorker('The template worker did not start in time'),
      WORKER_START_TIMEOUT_MS
    );
    this.startTimer.unref();
    worker.on('message', (message: WorkerMessage) => {
      if (worker !== this.worker) return;
      if ('ready' in message) {
        this.ready = true;
        if (this.startTimer) clearTimeout(this.startTimer);
        this.startTimer = null;
        this.next();
        return;
      }
      if (!this.current || message.id !== this.current.job.id) return;
      clearTimeout(this.current.timer);
      const { job } = this.current;
      this.current = null;
      job.resolve(message.outcome);
      this.next();
    });
    worker.on('error', (err) => {
      if (worker === this.worker) this.stopWorker(`The template stopped its worker: ${err.message}`);
    });
    worker.on('exit', () => {
      if (worker === this.worker) this.stopWorker('The template stopped its worker');
    });
  }

  /**
   * Stop the thread. The render it ran is reported as over its budget; renders still waiting go to a new thread,
   * unless the thread never started, then they fail too, so a broken worker does not restart in a loop.
   */
  private stopWorker(message: string): void {
    const worker = this.worker;
    const started = this.ready;
    this.worker = null;
    this.ready = false;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    const current = this.current;
    this.current = null;
    if (worker) void worker.terminate().catch(() => {});
    if (current) {
      clearTimeout(current.timer);
      current.job.resolve({ ok: false, reason: 'limit', message });
    }
    if (!started) {
      logger.error('The notification template worker did not start', { error: message });
      this.failWaiting(message);
      return;
    }
    this.next();
  }

  private failWaiting(message: string): void {
    for (const job of this.waiting.splice(0)) job.resolve({ ok: false, reason: 'error', message });
  }
}

const renderer = new TemplateRenderWorker(TEMPLATE_RENDER_TIME_LIMIT_MS);

/** Render a notification template in the template worker, within its time, memory and output budget. */
export function renderNotificationTemplate(template: string, context: object): Promise<TemplateRenderOutcome> {
  return renderer.render(template, context);
}

/**
 * Render a stored template for a delivery or an alert message. A template that cannot render gives the raw JSON of
 * the context, so the delivery still carries the event.
 */
export async function renderTemplate(template: string, context: object): Promise<string> {
  const outcome = await renderNotificationTemplate(template, context);
  if (outcome.ok) return outcome.rendered;
  if (outcome.reason !== 'error') {
    logger.warn('A notification template was not rendered; the event data is sent instead', {
      reason: outcome.reason,
      error: outcome.message,
    });
  }
  return JSON.stringify(context);
}
