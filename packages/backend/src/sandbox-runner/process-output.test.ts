import { describe, expect, it, vi } from 'vitest';
import {
  FINISHED_OUTPUT_RETENTION_MS,
  FinishedProcessOutputs,
  readSandboxOutput,
  tailOutputLines,
} from './process-output.js';

const DOCKER_MISSING = '{"message":"No such container: container-1"}\n';

describe('sandbox process output', () => {
  it('reads a running container from its log', async () => {
    const finished = new FinishedProcessOutputs();
    const logs = vi.fn(async () => 'line\n');

    await expect(
      readSandboxOutput({ containerId: 'container-1', tail: 10, finished, logs, exists: async () => true })
    ).resolves.toBe('line\n');
    expect(logs).toHaveBeenCalledWith('container-1', 10);
  });

  it('gives the kept output of a removed container, not the error Docker answers with', async () => {
    const finished = new FinishedProcessOutputs();
    finished.set('container-1', { output: 'one\ntwo\nthree\n', workspaceQuotaStopped: false });

    await expect(
      readSandboxOutput({
        containerId: 'container-1',
        tail: 2,
        finished,
        logs: async () => DOCKER_MISSING,
        exists: async () => false,
      })
    ).resolves.toBe('two\nthree\n');
  });

  it('takes the kept output when the container is removed while its log is read', async () => {
    const finished = new FinishedProcessOutputs();
    const logs = vi.fn(async () => {
      finished.set('container-1', { output: 'done\n', workspaceQuotaStopped: false });
      return DOCKER_MISSING;
    });

    await expect(
      readSandboxOutput({ containerId: 'container-1', finished, logs, exists: async () => false })
    ).resolves.toBe('done\n');
  });

  it('has no output for a removed container nothing was kept for', async () => {
    await expect(
      readSandboxOutput({
        containerId: 'container-1',
        finished: new FinishedProcessOutputs(),
        logs: async () => DOCKER_MISSING,
        exists: async () => false,
      })
    ).resolves.toBeNull();
  });

  it('reports a log that cannot be read from a container that still exists', async () => {
    await expect(
      readSandboxOutput({
        containerId: 'container-1',
        finished: new FinishedProcessOutputs(),
        logs: async () => {
          throw new Error('Docker container logs failed (500): busy');
        },
        exists: async () => true,
      })
    ).rejects.toThrow('Docker container logs failed (500)');
  });

  it('keeps outputs for a few minutes and only so many of them', () => {
    const finished = new FinishedProcessOutputs(FINISHED_OUTPUT_RETENTION_MS, 2);
    finished.set('a', { output: 'a', workspaceQuotaStopped: true }, 0);
    finished.set('b', { output: 'b', workspaceQuotaStopped: false }, 1);
    finished.set('c', { output: 'c', workspaceQuotaStopped: false }, 2);

    expect(finished.get('a', 3)).toBeUndefined();
    expect(finished.get('b', 3)).toEqual({ output: 'b', workspaceQuotaStopped: false });
    expect(finished.get('c', FINISHED_OUTPUT_RETENTION_MS + 2)).toBeUndefined();
  });

  it('remembers that the workspace watch stopped a removed sandbox', () => {
    const finished = new FinishedProcessOutputs();
    finished.set('container-1', { output: '', workspaceQuotaStopped: true });

    expect(finished.get('container-1')?.workspaceQuotaStopped).toBe(true);
  });

  it('takes the last lines of an output like Docker does', () => {
    expect(tailOutputLines('a\nb\nc\n', 2)).toBe('b\nc\n');
    expect(tailOutputLines('a\nb\nc', 1)).toBe('c');
    expect(tailOutputLines('a\nb\n', 10)).toBe('a\nb\n');
    expect(tailOutputLines('a\nb\n', 0)).toBe('');
    expect(tailOutputLines('a\nb\n')).toBe('a\nb\n');
  });
});
