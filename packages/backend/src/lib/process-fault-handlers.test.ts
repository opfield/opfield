import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const backendRoot = fileURLToPath(new URL('../..', import.meta.url));
const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

/**
 * Runs a script in a fresh Node process the way production runs the server: production logger configuration and
 * --unhandled-rejections=throw, which ends the process on a rejection no handler takes.
 */
function runServerProcess(script: string) {
  return spawnSync(
    process.execPath,
    ['--unhandled-rejections=throw', '--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: backendRoot,
      env: { ...process.env, NODE_ENV: 'production', LOG_LEVEL: 'info' },
      encoding: 'utf8',
      timeout: 60_000,
    }
  );
}

describe('process fault handlers', () => {
  it('log a stray rejection and exception and keep the process serving', () => {
    const result = runServerProcess(`
      const { installProcessFaultHandlers } = await import(${moduleUrl('./process-fault-handlers.ts')});
      installProcessFaultHandlers();
      Promise.reject(new Error('stray rejection'));
      setTimeout(() => { throw new Error('stray exception'); }, 10);
      setTimeout(() => { console.log('STILL-SERVING'); process.exit(0); }, 300);
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('STILL-SERVING');
    expect(result.stdout).toContain('stray rejection');
    expect(result.stdout).toContain('stray exception');
  });

  it('keep the process up when an inference WebSocket frame is null', () => {
    const result = runServerProcess(`
      await import('reflect-metadata');
      const { installProcessFaultHandlers } = await import(${moduleUrl('./process-fault-handlers.ts')});
      installProcessFaultHandlers();
      const { container, TOKENS } = await import(${moduleUrl('../container.ts')});
      const reply = [[null, 0], [null, 0], [null, 1], [null, 1]];
      const pipeline = { zremrangebyscore() {}, zcard() {}, zadd() {}, expire() {}, exec: async () => reply };
      container.registerInstance(TOKENS.RedisClient, { pipeline: () => pipeline });
      const { createCoreResponsesWSHandlers } = await import(${moduleUrl('../modules/inference/core/inference-core-proxy.ws.ts')});
      const handlers = createCoreResponsesWSHandlers(
        { user: { id: 'user-1' }, tokenId: 'token-1', tokenPrefix: 'opfi_1', rawToken: 'opfi_x' },
        1024 * 1024
      );
      const sent = [];
      const ws = { send: (data) => sent.push(JSON.parse(data)), close() {}, readyState: 1 };
      // The WebSocket adapter calls onMessage and drops the promise it returns.
      handlers.onMessage({ data: 'null' }, ws);
      setTimeout(() => { console.log('FRAMES ' + JSON.stringify(sent)); process.exit(0); }, 300);
    `);
    expect(result.status, result.stderr).toBe(0);
    const frames = JSON.parse(result.stdout.split('FRAMES ')[1] ?? '[]');
    expect(frames).toEqual([expect.objectContaining({ type: 'error', status: 400 })]);
  });
});
