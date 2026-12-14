import fsSync from 'node:fs';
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

/** Entries measured between two yields to the event loop: a long walk does not hold up the runner's requests. */
const MEASURE_ENTRIES_PER_YIELD = 2_000;

/**
 * Measures a workspace and stops as soon as it is over `maxBytes` or holds more than `maxEntries` entries, so a
 * workspace filled with millions of files costs no more to check than one at the limit. The directory reads and
 * stats are synchronous (several times faster than one promise per entry), and the walk yields to the event loop
 * every MEASURE_ENTRIES_PER_YIELD entries.
 */
export async function measureWorkspaceWithinLimits(
  directory: string,
  limits: { maxBytes: number; maxEntries: number }
): Promise<WorkspaceMeasurement> {
  let bytes = 0;
  let entries = 0;
  let exceeded = false;
  const yieldToRequests = () => new Promise<void>((resolve) => setImmediate(resolve));

  const walk = async (current: string): Promise<void> => {
    const dirEntries = fsSync.readdirSync(current, { withFileTypes: true });
    for (const entry of dirEntries) {
      if (exceeded) return;
      entries += 1;
      if (entries > limits.maxEntries) {
        exceeded = true;
        return;
      }
      if (entries % MEASURE_ENTRIES_PER_YIELD === 0) await yieldToRequests();
      const entryPath = path.join(current, entry.name);
      let stat: fsSync.Stats | undefined;
      try {
        stat = fsSync.lstatSync(entryPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        await walk(entryPath).catch(() => {});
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
  maxEntries = SANDBOX_WORKSPACE_MAX_ENTRIES,
  onMeasured?: (workspace: WatchedWorkspace, measured: WorkspaceMeasurement) => void
): Promise<string[]> {
  const stopped: string[] = [];
  for (const workspace of workspaces) {
    if (!Number.isSafeInteger(workspace.reservationBytes) || workspace.reservationBytes <= 0) continue;
    const measured = await measureWorkspaceWithinLimits(workspace.workspaceDir, {
      maxBytes: workspace.reservationBytes,
      maxEntries,
    }).catch(() => null);
    if (measured) onMeasured?.(workspace, measured);
    if (!measured?.exceeded) continue;
    await stop(workspace.containerId);
    stopped.push(workspace.containerId);
  }
  return stopped;
}

/** How often the runner looks at the disk the workspaces are on (one statfs call). */
export const WORKSPACE_DISK_CHECK_INTERVAL_MS = 1_000;
/** Every running sandbox's workspace is measured at least this often. */
export const WORKSPACE_FULL_MEASURE_INTERVAL_MS = 5_000;
/** A measurement brought forward waits this many times as long as the last one took, so measuring stays a small share. */
const EARLY_MEASURE_GAP_FACTOR = 4;

/**
 * When to measure the running sandboxes' workspaces. Measuring walks every workspace, so it runs every
 * WORKSPACE_FULL_MEASURE_INTERVAL_MS; in between, the disk the workspaces are on is looked at every second, and once
 * it has grown by more than the smallest room any workspace had left at the last measurement, the measurement runs
 * at once. A sandbox writing to its disk is then stopped within about a second of passing its reservation, while
 * workspaces that do not grow cost one statfs a second. A measurement is brought forward at most once per
 * EARLY_MEASURE_GAP_FACTOR times the duration of the last one.
 */
export class WorkspaceMeasureSchedule {
  private lastStartedAt: number | null = null;
  private lastDurationMs = 0;
  /** The disk's used bytes when the last measurement started, lowered when the disk is seen emptier since. */
  private baselineUsedBytes: number | null = null;
  private headroomBytes = Number.POSITIVE_INFINITY;

  constructor(private readonly fullIntervalMs = WORKSPACE_FULL_MEASURE_INTERVAL_MS) {}

  /** Whether to measure now, given the disk's used bytes (null when they could not be read). */
  due(now: number, diskUsedBytes: number | null): boolean {
    if (this.lastStartedAt === null || now - this.lastStartedAt >= this.fullIntervalMs) return true;
    if (diskUsedBytes === null || this.baselineUsedBytes === null) return false;
    this.baselineUsedBytes = Math.min(this.baselineUsedBytes, diskUsedBytes);
    if (now - this.lastStartedAt < this.lastDurationMs * EARLY_MEASURE_GAP_FACTOR) return false;
    return diskUsedBytes - this.baselineUsedBytes >= this.headroomBytes;
  }

  /** A measurement ran: when, the disk's used bytes when it started, and the smallest room a workspace had left. */
  measured(input: { startedAt: number; finishedAt: number; diskUsedBytes: number | null; headroomBytes: number }) {
    this.lastStartedAt = input.startedAt;
    this.lastDurationMs = Math.max(0, input.finishedAt - input.startedAt);
    this.baselineUsedBytes = input.diskUsedBytes;
    this.headroomBytes = Math.max(0, input.headroomBytes);
  }

  /** A sandbox started: its room is not known yet, so the next check measures. */
  sandboxStarted(): void {
    this.lastStartedAt = null;
  }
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
