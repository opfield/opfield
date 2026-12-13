import { describe, expect, it } from 'vitest';
import { inspectConsoleCommand, normalizeConsoleCommand, parseConsoleCommandResult } from './ai.console-safety.js';

describe('AI console command safety', () => {
  it('normalizes argv commands and rejects invalid shapes', () => {
    expect(normalizeConsoleCommand(['sh', '-lc', 'echo ok'])).toEqual(['sh', '-lc', 'echo ok']);
    expect(() => normalizeConsoleCommand('echo ok')).toThrow('command must be an array of strings');
    expect(() => normalizeConsoleCommand([])).toThrow('command is required');
    expect(() => normalizeConsoleCommand(['sh', ''])).toThrow('command argument 1 must not be empty');
  });

  it('marks risky commands without blocking ordinary safe reads', () => {
    expect(inspectConsoleCommand(['ls', '-la', '/tmp'])).toMatchObject({ risky: false, blocked: false });
    expect(inspectConsoleCommand(['systemctl', 'restart', 'nginx'])).toMatchObject({ risky: true, blocked: false });
    expect(inspectConsoleCommand(['sh', '-lc', 'rm -rf /tmp/build-cache'])).toMatchObject({
      risky: true,
      blocked: false,
    });
  });

  it('hard-blocks catastrophic host or container breaking commands', () => {
    expect(inspectConsoleCommand(['rm', '-rf', '/'])).toMatchObject({ risky: true, blocked: true });
    expect(inspectConsoleCommand(['sh', '-lc', 'dd if=/dev/zero of=/dev/sda bs=1M'])).toMatchObject({
      risky: true,
      blocked: true,
    });
    expect(inspectConsoleCommand(['bash', '-lc', ':(){ :|:& };:'])).toMatchObject({ risky: true, blocked: true });
    expect(inspectConsoleCommand(['rm', '-fR', '--no-preserve-root', '/*'])).toMatchObject({ blocked: true });
    expect(inspectConsoleCommand(['sh', '-lc', 'echo hi; mkfs.ext4 -F /dev/nvme0n1'])).toMatchObject({ blocked: true });
    expect(inspectConsoleCommand(['sh', '-lc', 'cd /tmp && dd bs=1M if=/dev/zero of=/dev/vdb'])).toMatchObject({
      blocked: true,
    });
  });

  it('keeps disk writes to files and devices in other segments unblocked', () => {
    expect(inspectConsoleCommand(['sh', '-lc', 'dd if=/dev/zero of=/tmp/disk.img bs=1M count=1'])).toMatchObject({
      risky: true,
      blocked: false,
    });
    expect(inspectConsoleCommand(['sh', '-lc', 'dd if=/dev/zero of=/tmp/x; echo of=/dev/sda'])).toMatchObject({
      blocked: false,
    });
    expect(inspectConsoleCommand(['sh', '-lc', 'mkfs.ext4 /tmp/disk.img'])).toMatchObject({ blocked: false });
    expect(inspectConsoleCommand(['rm', '-v', '/'])).toMatchObject({ blocked: false });
    expect(inspectConsoleCommand(['rm', '-rf', '/tmp/x'])).toMatchObject({ blocked: false });
  });

  it('inspects the largest accepted commands in linear time', () => {
    const word = 'r'.repeat(16 * 1024 - 8);
    const commands = [
      ['rm', `-${word}`],
      ['rm', ...Array.from({ length: 63 }, () => `-${word}`)],
      ['sh', '-lc', 'dd '.repeat(5000)],
      Array.from({ length: 64 }, () => 'dd '.repeat(5000)),
      Array.from({ length: 64 }, () => 'mkfs '.repeat(3000)),
    ];
    for (const command of commands) {
      const startedAt = performance.now();
      expect(inspectConsoleCommand(command).blocked).toBe(false);
      expect(performance.now() - startedAt).toBeLessThan(200);
    }
  });

  it('parses daemon command results defensively', () => {
    expect(parseConsoleCommandResult(JSON.stringify({ stdout: 'ok', stderr: 'warn', exitCode: 0 }))).toEqual({
      stdout: 'ok',
      stderr: 'warn',
      exitCode: 0,
      truncated: false,
    });
    expect(parseConsoleCommandResult('raw output')).toEqual({ stdout: 'raw output' });
  });
});
