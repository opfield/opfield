import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { logger } from '@/lib/logger.js';
import { AppError } from '@/middleware/error-handler.js';
import type { NginxTemplateRenderOutcome } from './nginx-template-engine.js';

/**
 * Route templates and advanced configs are Handlebars written by users, so they render in a worker thread of their
 * own with a time budget and a heap limit: content that loops or grows without end stops that thread, not the
 * backend, and the API, the node streams and the timers keep their event loop. Renders run one at a time in the
 * order they were asked for; a route config renders in milliseconds, so the budget only ever stops a runaway one.
 * The thread starts on the first render and again after it was stopped.
 */
export const NGINX_TEMPLATE_RENDER_TIME_LIMIT_MS = 2_000;
const WORKER_START_TIMEOUT_MS = 20_000;
const WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 };

interface RenderJob {
  id: number;
  content: string;
  context: Record<string, unknown>;
  resolve: (outcome: NginxTemplateRenderOutcome) => void;
}

type WorkerMessage = { ready: true } | { id: number; outcome: NginxTemplateRenderOutcome };

function spawnTemplateWorker(): Worker {
  const options = { name: 'opfield-nginx-templates', resourceLimits: WORKER_RESOURCE_LIMITS };
  // The build runs the compiled entry next to this file.
  if (!import.meta.url.endsWith('.ts')) {
    return new Worker(new URL('./nginx-template.worker.js', import.meta.url), options);
  }
  // Development and tests run the sources: the worker registers tsx first, found from this package and with this
  // package's tsconfig (its `@/` paths), so it starts the same whatever directory the process runs in.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href;
  const tsconfig = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url));
  const entry = new URL('./nginx-template.worker.ts', import.meta.url).href;
  return new Worker(
    `import(${JSON.stringify(tsx)}).then((api) => { (api.register ?? api.default.register)({ tsconfig: ${JSON.stringify(
      tsconfig
    )} }); return import(${JSON.stringify(entry)}); });`,
    { ...options, eval: true }
  );
}

function limitOutcome(message: string): NginxTemplateRenderOutcome {
  return { ok: false, error: { name: 'Error', message, statusCode: 400, code: 'TEMPLATE_RENDER_LIMIT' } };
}

class NginxTemplateRenderWorker {
  private worker: Worker | null = null;
  private ready = false;
  private startTimer: NodeJS.Timeout | null = null;
  private current: { job: RenderJob; timer: NodeJS.Timeout } | null = null;
  private readonly waiting: RenderJob[] = [];
  private nextId = 1;

  constructor(private readonly timeLimitMs: number) {}

  render(content: string, context: Record<string, unknown>): Promise<NginxTemplateRenderOutcome> {
    return new Promise((resolve) => {
      this.waiting.push({ id: this.nextId++, content, context, resolve });
      this.next();
    });
  }

  private next(): void {
    this.dispatch();
    // A render in flight or waiting keeps the process alive (a script awaiting it); an idle thread does not.
    if (this.current || this.waiting.length > 0) this.worker?.ref();
    else this.worker?.unref();
  }

  private dispatch(): void {
    if (this.current || this.waiting.length === 0) return;
    if (!this.worker) {
      this.start();
      return;
    }
    if (!this.ready) return;
    const job = this.waiting.shift() as RenderJob;
    try {
      // The context is copied to the worker here; a value that cannot be copied fails this render only.
      this.worker.postMessage({ id: job.id, content: job.content, context: job.context });
    } catch (err) {
      job.resolve({
        ok: false,
        error: { name: 'Error', message: err instanceof Error ? err.message : String(err) },
      });
      this.dispatch();
      return;
    }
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
      current.job.resolve(limitOutcome(message));
    }
    if (!started) {
      logger.error('The nginx template worker did not start', { error: message });
      this.failWaiting(message);
      return;
    }
    this.next();
  }

  private failWaiting(message: string): void {
    for (const job of this.waiting.splice(0)) {
      job.resolve({ ok: false, error: { name: 'Error', message } });
    }
  }
}

const renderer = new NginxTemplateRenderWorker(NGINX_TEMPLATE_RENDER_TIME_LIMIT_MS);

/**
 * Render nginx template content with a context in the template worker. A refusal a helper raised comes back as the
 * same API error, any other error with its message, as the render on this thread threw them before.
 */
export async function renderNginxTemplate(content: string, context: Record<string, unknown>): Promise<string> {
  const outcome = await renderer.render(content, context);
  if (outcome.ok) return outcome.rendered;
  const { error } = outcome;
  if (error.statusCode !== undefined && error.code !== undefined) {
    throw new AppError(error.statusCode, error.code, error.message);
  }
  const failure = new Error(error.message);
  failure.name = error.name;
  throw failure;
}
