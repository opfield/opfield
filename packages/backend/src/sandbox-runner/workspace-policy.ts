import fs from 'node:fs/promises';
import path from 'node:path';

export const SANDBOX_DISK_USAGE_LIMIT = 0.8;

export interface WorkspaceFilesystemUsage {
  totalBytes: number;
  usedBytes: number;
}

export interface WorkspaceAdmissionInput extends WorkspaceFilesystemUsage {
  activeReservationBytes: number;
  requestedReservationBytes: number;
}

export interface WorkspaceAdmission {
  allowed: boolean;
  limitBytes: number;
  projectedBytes: number;
}

export function remainingWorkspaceReservationBytes(reservationBytes: number, usageBytes: number): number {
  if (
    !Number.isSafeInteger(reservationBytes) ||
    reservationBytes <= 0 ||
    !Number.isSafeInteger(usageBytes) ||
    usageBytes < 0
  ) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Math.max(0, reservationBytes - usageBytes);
}

export function evaluateWorkspaceAdmission(input: WorkspaceAdmissionInput): WorkspaceAdmission {
  const limitBytes = Math.floor(input.totalBytes * SANDBOX_DISK_USAGE_LIMIT);
  const projectedBytes = input.usedBytes + input.activeReservationBytes + input.requestedReservationBytes;
  const hasValidInputs =
    Number.isSafeInteger(input.totalBytes) &&
    input.totalBytes > 0 &&
    Number.isSafeInteger(input.usedBytes) &&
    input.usedBytes >= 0 &&
    input.usedBytes <= input.totalBytes &&
    Number.isSafeInteger(input.activeReservationBytes) &&
    input.activeReservationBytes >= 0 &&
    Number.isSafeInteger(input.requestedReservationBytes) &&
    input.requestedReservationBytes > 0 &&
    Number.isSafeInteger(projectedBytes);
  return {
    allowed: hasValidInputs && projectedBytes < limitBytes,
    limitBytes,
    projectedBytes,
  };
}

export async function measureWorkspaceUsageBytes(directory: string): Promise<number> {
  let total = 0;

  const walk = async (current: string): Promise<void> => {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      const stat = await fs.lstat(entryPath);
      if (stat.isDirectory()) {
        await walk(entryPath);
        continue;
      }
      if (stat.isFile()) {
        const allocatedBytes = typeof stat.blocks === 'number' && stat.blocks > 0 ? stat.blocks * 512 : stat.size;
        total += Math.max(stat.size, allocatedBytes);
      }
    }
  };

  await walk(directory);
  return total;
}

/** A workspace holding more files than this is stopped like one over its byte reservation. */
export const SANDBOX_WORKSPACE_MAX_ENTRIES = 200_000;

export interface WorkspaceMeasurement {
  bytes: number;
  entries: number;
  /** Measuring stopped early because a limit was already passed. */
  exceeded: boolean;
}

/**
 * Measures a workspace and stops as soon as it is over `maxBytes` or holds more than `maxEntries` entries, so a
 * workspace filled with millions of files costs no more to check than one at the limit.
 */
export async function measureWorkspaceWithinLimits(
  directory: string,
  limits: { maxBytes: number; maxEntries: number }
): Promise<WorkspaceMeasurement> {
  let bytes = 0;
  let entries = 0;
  let exceeded = false;

  const walk = async (current: string): Promise<void> => {
    const dirEntries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (exceeded) return;
      entries += 1;
      if (entries > limits.maxEntries) {
        exceeded = true;
        return;
      }
      const entryPath = path.join(current, entry.name);
      const stat = await fs.lstat(entryPath).catch(() => null);
      if (!stat) continue;
      if (stat.isDirectory()) {
        await walk(entryPath);
        continue;
      }
      if (stat.isFile()) {
        const allocatedBytes = typeof stat.blocks === 'number' && stat.blocks > 0 ? stat.blocks * 512 : stat.size;
        bytes += Math.max(stat.size, allocatedBytes);
        if (bytes > limits.maxBytes) {
          exceeded = true;
          return;
        }
      }
    }
  };

  await walk(directory);
  return { bytes, entries, exceeded };
}

export interface WatchedWorkspace {
  containerId: string;
  workspaceDir: string;
  reservationBytes: number;
}

/**
 * Stops every sandbox whose workspace passed its reservation or the entry cap; the others are not touched. Returns
 * the stopped containers. A workspace that cannot be measured (removed meanwhile) is skipped.
 */
export async function enforceWorkspaceQuotas(
  workspaces: WatchedWorkspace[],
  stop: (containerId: string) => Promise<void>,
  maxEntries = SANDBOX_WORKSPACE_MAX_ENTRIES
): Promise<string[]> {
  const stopped: string[] = [];
  for (const workspace of workspaces) {
    if (!Number.isSafeInteger(workspace.reservationBytes) || workspace.reservationBytes <= 0) continue;
    const measured = await measureWorkspaceWithinLimits(workspace.workspaceDir, {
      maxBytes: workspace.reservationBytes,
      maxEntries,
    }).catch(() => null);
    if (!measured?.exceeded) continue;
    await stop(workspace.containerId);
    stopped.push(workspace.containerId);
  }
  return stopped;
}

/**
 * Kernel limits of a sandbox's processes: no file it writes may grow past the workspace reservation (the write fails
 * with EFBIG, or the process gets SIGXFSZ), and no core files are written into the workspace.
 */
export function sandboxUlimits(reservationBytes: number): Array<{ Name: string; Soft: number; Hard: number }> {
  const fileSize = Number.isSafeInteger(reservationBytes) && reservationBytes > 0 ? reservationBytes : 0;
  return [
    ...(fileSize > 0 ? [{ Name: 'fsize', Soft: fileSize, Hard: fileSize }] : []),
    { Name: 'core', Soft: 0, Hard: 0 },
  ];
}
