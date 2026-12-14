// Event-loop delay under a synthetic hashing load: CI fails when the backend's own thread stalls while sign-in
// passwords are being checked, because that thread also serves the API, the node gRPC streams and lease timers.
//
// The load is what a sign-in flood costs: cost-12 bcrypt compares offered faster than the shared password hash pool
// can check them (the pool runs them on its worker threads and refuses the excess), plus route templates that never
// finish rendering, which the nginx template worker has to stop. The event loop meanwhile only answers timers, so its
// delay stays near the timer resolution; anything on the loop that hashes or renders shows up as delays of hundreds
// of milliseconds. The limit sits far between the two, so a busy CI runner does not fail it and a regression does.
//
// Run from packages/backend: `pnpm bench:event-loop`. EVENT_LOOP_P99_LIMIT_MS overrides the limit.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import bcrypt from 'bcryptjs';
import { isPasswordChecksBusy, passwordHashPool } from '../src/lib/password-hash-pool.js';
import { renderNginxTemplate } from '../src/modules/proxy/nginx-template-renderer.js';

const P99_LIMIT_MS = Number(process.env.EVENT_LOOP_P99_LIMIT_MS ?? 100);
const HASHING_MS = 15_000;
const TEMPLATES_MS = 6_000;
const SIGN_IN_INTERVAL_MS = 5;
const RESOLUTION_MS = 10;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (nanoseconds: number) => Math.round((nanoseconds / 1e6) * 10) / 10;

interface PhaseResult {
  name: string;
  p50: number;
  p99: number;
  max: number;
  detail: string;
}

/** Measure the loop's delay while `load` runs until `stop` is set. */
async function measure(
  name: string,
  durationMs: number,
  load: (stopped: () => boolean) => Promise<string>
): Promise<PhaseResult> {
  const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  let stop = false;
  histogram.enable();
  const running = load(() => stop);
  await sleep(durationMs);
  stop = true;
  histogram.disable();
  const detail = await running;
  return {
    name,
    p50: ms(histogram.percentile(50)),
    p99: ms(histogram.percentile(99)),
    max: ms(histogram.max),
    detail,
  };
}

/** The histogram sees a stall: a loop blocked on purpose for 300 ms must show as at least 250 ms. */
async function calibrate(): Promise<void> {
  const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  histogram.enable();
  await sleep(50);
  const until = Date.now() + 300;
  while (Date.now() < until) {
    // Busy on purpose.
  }
  await sleep(50);
  histogram.disable();
  if (ms(histogram.max) < 250) {
    throw new Error(`The event-loop histogram did not record a 300 ms stall (max ${ms(histogram.max)} ms)`);
  }
}

async function signInFlood(stopped: () => boolean): Promise<string> {
  const hash = bcrypt.hashSync('a stored password', 12);
  let checked = 0;
  let refused = 0;
  const pending: Promise<void>[] = [];
  while (!stopped()) {
    pending.push(
      passwordHashPool.compare('a wrong password', hash).then(
        () => {
          checked += 1;
        },
        (error: unknown) => {
          if (!isPasswordChecksBusy(error)) throw error;
          refused += 1;
        }
      )
    );
    await sleep(SIGN_IN_INTERVAL_MS);
  }
  await Promise.all(pending);
  if (checked === 0) throw new Error('No password was checked during the hashing load');
  return `${checked} compares checked, ${refused} refused while the pool was busy`;
}

async function runawayTemplates(stopped: () => boolean): Promise<string> {
  // Nested loops over the route's names: 10^12 iterations, stopped by the worker's time budget.
  const content = `${'{{#each @root.names}}'.repeat(12)}x${'{{/each}}'.repeat(12)}`;
  const context = { names: Array.from({ length: 10 }, (_, index) => `n${index}`) };
  let stoppedRenders = 0;
  let rendered = 0;
  while (!stopped()) {
    await Promise.all([
      renderNginxTemplate(content, context).then(
        () => {
          throw new Error('A runaway template finished rendering');
        },
        (error: unknown) => {
          if ((error as { code?: string }).code !== 'TEMPLATE_RENDER_LIMIT') throw error;
          stoppedRenders += 1;
        }
      ),
      renderNginxTemplate('server_name {{#each names}}{{this}} {{/each}};', context).then(() => {
        rendered += 1;
      }),
    ]);
  }
  if (stoppedRenders === 0) throw new Error('No runaway template render was stopped');
  return `${stoppedRenders} runaway renders stopped, ${rendered} route renders finished`;
}

async function main(): Promise<void> {
  await calibrate();
  // Start the pool's workers before measuring, as a running backend has them after its first sign-in.
  await Promise.all(Array.from({ length: 4 }, () => passwordHashPool.hash('warm up', 4, { wait: true })));
  await renderNginxTemplate('{{x}}', { x: 'warm up' });

  const results = [
    await measure('password hashing', HASHING_MS, signInFlood),
    await measure('runaway templates', TEMPLATES_MS, runawayTemplates),
  ];
  let failed = false;
  for (const result of results) {
    const verdict = result.p99 <= P99_LIMIT_MS ? 'ok' : 'OVER LIMIT';
    if (result.p99 > P99_LIMIT_MS) failed = true;
    console.log(
      `${result.name}: event-loop delay p50 ${result.p50} ms, p99 ${result.p99} ms, max ${result.max} ms ` +
        `(limit p99 ${P99_LIMIT_MS} ms, ${verdict}); ${result.detail}`
    );
  }
  if (failed) {
    console.error('The event loop was delayed past the limit under load: CPU work runs on the backend thread.');
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
