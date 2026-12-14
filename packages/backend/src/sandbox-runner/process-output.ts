/** The last `tail` lines of an output, the way Docker's `tail` reads a container's log; all of it without a tail. */
export function tailOutputLines(output: string, tail?: number): string {
  if (tail === undefined || !Number.isFinite(tail)) return output;
  const count = Math.max(0, Math.floor(tail));
  if (count === 0 || output === '') return '';
  const endsWithNewline = output.endsWith('\n');
  const lines = (endsWithNewline ? output.slice(0, -1) : output).split('\n');
  if (lines.length <= count) return output;
  return `${lines.slice(-count).join('\n')}${endsWithNewline ? '\n' : ''}`;
}

export interface FinishedProcessOutput {
  output: string;
  /** The workspace watch stopped the sandbox for passing its reservation. */
  workspaceQuotaStopped: boolean;
}

/** How long the runner keeps the output of a removed sandbox for Opfield to record. */
export const FINISHED_OUTPUT_RETENTION_MS = 10 * 60_000;
/** Outputs of removed sandboxes kept at once (each at most the output limit). */
export const FINISHED_OUTPUT_MAX_ENTRIES = 64;

/**
 * Outputs of sandboxes the runner removed, kept for a few minutes: a job's container can be removed (its time ran out,
 * it was stopped) before Opfield asked for its output and recorded it.
 */
export class FinishedProcessOutputs {
  private readonly entries = new Map<string, FinishedProcessOutput & { at: number }>();

  constructor(
    private readonly retentionMs = FINISHED_OUTPUT_RETENTION_MS,
    private readonly maxEntries = FINISHED_OUTPUT_MAX_ENTRIES
  ) {}

  set(containerId: string, entry: FinishedProcessOutput, now = Date.now()): void {
    this.prune(now);
    this.entries.delete(containerId);
    this.entries.set(containerId, { ...entry, at: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get(containerId: string, now = Date.now()): FinishedProcessOutput | undefined {
    this.prune(now);
    const entry = this.entries.get(containerId);
    return entry ? { output: entry.output, workspaceQuotaStopped: entry.workspaceQuotaStopped } : undefined;
  }

  private prune(now: number): void {
    for (const [containerId, entry] of this.entries) {
      if (now - entry.at < this.retentionMs) break;
      this.entries.delete(containerId);
    }
  }
}

export const PROCESS_OUTPUT_UNAVAILABLE = 'sandbox process output is no longer available';

/**
 * A sandbox's output: from its container while it exists, else what the runner kept when it removed it. Docker
 * answers a log request for a removed container with its own error text, which is never taken as output: a container
 * that is gone after its log was read gives the kept output, or null when none was kept.
 */
export async function readSandboxOutput(input: {
  containerId: string;
  tail?: number;
  finished: FinishedProcessOutputs;
  logs: (containerId: string, tail?: number) => Promise<string>;
  exists: (containerId: string) => Promise<boolean>;
}): Promise<string | null> {
  const kept = input.finished.get(input.containerId);
  if (kept) return tailOutputLines(kept.output, input.tail);
  let logs: string | null = null;
  let logsError: unknown = null;
  try {
    logs = await input.logs(input.containerId, input.tail);
  } catch (error) {
    logsError = error;
  }
  if (await input.exists(input.containerId)) {
    if (logs === null) throw logsError;
    return logs;
  }
  const late = input.finished.get(input.containerId);
  return late ? tailOutputLines(late.output, input.tail) : null;
}
