import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AppError } from '@/middleware/error-handler.js';

/** Password checks that may wait for a free worker; one more is refused with 503 and Retry-After. */
export const PASSWORD_HASH_QUEUE_LIMIT = 32;

/** Workers of the pool: at most four, and one CPU stays free for the event loop. */
export function defaultPasswordHashWorkers(cpus = availableParallelism()): number {
  return Math.max(1, Math.min(4, cpus - 1));
}

// The worker runs bcryptjs only. It is evaluated from this string with the package's resolved location, so it starts
// the same way from the sources (tests, tsx) and from the built dist. Only dynamic import() is used: the string runs as
// a script or as a module depending on how the process was started. Tasks posted before it loads wait in its port.
const WORKER_SOURCE = `
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  const loaded = await import(workerData.bcryptUrl);
  const bcrypt = loaded.default ?? loaded;
  parentPort.on('message', (task) => {
    let work;
    try {
      work = task.op === 'compare' ? bcrypt.compare(task.plain, task.hash) : bcrypt.hash(task.plain, task.rounds);
    } catch (error) {
      work = Promise.reject(error);
    }
    Promise.resolve(work).then(
      (result) => parentPort.postMessage({ result }),
      (error) => parentPort.postMessage({ error: String((error && error.message) || error) })
    );
  });
})();
`;

type HashTask = { op: 'compare'; plain: string; hash: string } | { op: 'hash'; plain: string; rounds: number };

export interface PasswordHashOptions {
  /**
   * Hashing an administrator asked for (a new enrollment token, an access list password) waits for a worker instead
   * of being refused, and does not take a place in the queue that sign-in attempts share. Only callers that already
   * hold an administrator's grant use it, so what waits this way is bounded by what administrators asked for.
   */
  wait?: boolean;
}

interface QueuedTask {
  task: HashTask;
  refusable: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export function passwordChecksBusy(): AppError {
  return new AppError(
    503,
    'PASSWORD_CHECKS_BUSY',
    'Too many sign-in attempts are being checked right now. Try again in a moment.',
    { retryAfterSeconds: 1 }
  );
}

/** A check the pool refused because its queue was full (see passwordChecksBusy). */
export function isPasswordChecksBusy(error: unknown): boolean {
  return error instanceof AppError && error.code === 'PASSWORD_CHECKS_BUSY';
}

/**
 * bcrypt off the event loop: a few worker threads, each checking one password at a time, and a short queue in front
 * of them shared by every caller (console sign-in, second-factor recovery codes, route sign-in pages, node
 * enrollment). A request that finds the queue full is refused at once (503, Retry-After), so a flood of sign-in
 * attempts costs those workers and never the loop that serves the API, the gRPC streams and the timers.
 */
export class PasswordHashPool {
  private readonly idle: Worker[] = [];
  private readonly running = new Map<Worker, QueuedTask>();
  private readonly queue: QueuedTask[] = [];
  /** Queued checks that are refused once the queue is full (all but those with `wait`). */
  private refusableQueued = 0;
  private bcryptUrl: string | undefined;

  constructor(
    private readonly workers = defaultPasswordHashWorkers(),
    private readonly queueLimit = PASSWORD_HASH_QUEUE_LIMIT
  ) {}

  compare(plain: string, hash: string, options: PasswordHashOptions = {}): Promise<boolean> {
    return this.submit({ op: 'compare', plain, hash }, options).then(Boolean);
  }

  hash(plain: string, rounds: number, options: PasswordHashOptions = {}): Promise<string> {
    return this.submit({ op: 'hash', plain, rounds }, options).then(String);
  }

  /** Checks running and waiting, for tests and diagnostics. */
  load(): { running: number; queued: number } {
    return { running: this.running.size, queued: this.queue.length };
  }

  private submit(task: HashTask, options: PasswordHashOptions): Promise<unknown> {
    const refusable = options.wait !== true;
    if (refusable && this.running.size >= this.workers && this.refusableQueued >= this.queueLimit) {
      return Promise.reject(passwordChecksBusy());
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ task, refusable, resolve, reject });
      if (refusable) this.refusableQueued += 1;
      this.drain();
    });
  }

  private drain(): void {
    while (this.queue.length > 0 && this.running.size < this.workers) {
      const next = this.queue.shift()!;
      if (next.refusable) this.refusableQueued -= 1;
      let worker: Worker;
      try {
        worker = this.idle.pop() ?? this.spawn();
      } catch (error) {
        next.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      this.running.set(worker, next);
      worker.ref();
      worker.postMessage(next.task);
    }
  }

  private spawn(): Worker {
    this.bcryptUrl ??= pathToFileURL(createRequire(import.meta.url).resolve('bcryptjs')).href;
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { bcryptUrl: this.bcryptUrl } });
    worker.on('message', (message: { result?: unknown; error?: string }) => {
      const current = this.running.get(worker);
      this.running.delete(worker);
      // An idle worker does not keep the process alive.
      worker.unref();
      this.idle.push(worker);
      if (current) {
        if (message.error !== undefined) current.reject(new Error(message.error));
        else current.resolve(message.result);
      }
      this.drain();
    });
    const lost = (error: Error) => {
      const current = this.running.get(worker);
      this.running.delete(worker);
      const idleIndex = this.idle.indexOf(worker);
      if (idleIndex >= 0) this.idle.splice(idleIndex, 1);
      current?.reject(error);
      this.drain();
    };
    worker.on('error', lost);
    worker.on('exit', (code) => lost(new Error(`Password hash worker exited with code ${code}`)));
    return worker;
  }
}

/**
 * The backend's one pool: every bcrypt hash and compare goes through it (sign-in passwords, recovery codes, route
 * sign-in pages, enrollment tokens, access list passwords), so none of them runs on the event loop.
 */
export const passwordHashPool = new PasswordHashPool();
