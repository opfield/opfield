import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enforceWorkspaceQuotas, measureWorkspaceWithinLimits, sandboxUlimits } from './workspace-policy.js';

const created: string[] = [];

async function workspace(files: Record<string, number>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opfield-workspace-test-'));
  created.push(dir);
  for (const [name, size] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), Buffer.alloc(size, 1));
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('sandbox workspace quotas', () => {
  it('stops only the sandbox whose workspace passed its reservation', async () => {
    const over = await workspace({ 'a.bin': 256 * 1024, 'nested/b.bin': 256 * 1024 });
    const within = await workspace({ 'a.bin': 64 * 1024 });
    const stop = vi.fn(async () => {});

    const stopped = await enforceWorkspaceQuotas(
      [
        { containerId: 'over', workspaceDir: over, reservationBytes: 300 * 1024 },
        { containerId: 'within', workspaceDir: within, reservationBytes: 300 * 1024 },
      ],
      stop
    );

    expect(stopped).toEqual(['over']);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('over');
  });

  it('stops a sandbox that fills its workspace with files rather than bytes', async () => {
    const many = await workspace(Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`f${index}`, 0])));
    const stop = vi.fn(async () => {});

    const stopped = await enforceWorkspaceQuotas(
      [{ containerId: 'many', workspaceDir: many, reservationBytes: 1024 * 1024 * 1024 }],
      stop,
      20
    );

    expect(stopped).toEqual(['many']);
  });

  it('stops measuring once a limit is passed', async () => {
    const dir = await workspace(Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`f${index}`, 0])));

    const measured = await measureWorkspaceWithinLimits(dir, { maxBytes: 1024, maxEntries: 10 });

    expect(measured.exceeded).toBe(true);
    expect(measured.entries).toBe(11);
  });

  it('skips a workspace that is already gone', async () => {
    const stop = vi.fn(async () => {});

    await expect(
      enforceWorkspaceQuotas(
        [
          {
            containerId: 'gone',
            workspaceDir: path.join(os.tmpdir(), 'opfield-missing-workspace'),
            reservationBytes: 1,
          },
        ],
        stop
      )
    ).resolves.toEqual([]);
    expect(stop).not.toHaveBeenCalled();
  });

  it('limits every file a sandbox writes to its reservation and writes no core files', () => {
    expect(sandboxUlimits(2 * 1024 * 1024 * 1024)).toEqual([
      { Name: 'fsize', Soft: 2 * 1024 * 1024 * 1024, Hard: 2 * 1024 * 1024 * 1024 },
      { Name: 'core', Soft: 0, Hard: 0 },
    ]);
  });
});
