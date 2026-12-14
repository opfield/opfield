/**
 * A map for per-session MCP state with a hard size: entries expire `ttlMs` after their last use, the least recently
 * used entry goes first when the map is full, and one group (a token) holds at most `maxPerGroup` entries, so one
 * client cannot push out the sessions of others. Expired entries are removed by a timer, not by scanning the map on
 * every request.
 */
export interface BoundedSessionMapOptions {
  ttlMs: number;
  maxEntries: number;
  maxPerGroup?: number;
  /** The group of a key; entries of one group count against maxPerGroup. */
  groupOf?: (key: string) => string;
  sweepIntervalMs?: number;
  now?: () => number;
}

interface Entry<V> {
  value: V;
  lastUsedAt: number;
  group: string;
}

export class BoundedSessionMap<V> {
  private readonly entries = new Map<string, Entry<V>>();
  /** Keys of each group, least recently used first. */
  private readonly groups = new Map<string, Set<string>>();
  private readonly now: () => number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: BoundedSessionMapOptions) {
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.get(key, { touch: false }) !== undefined;
  }

  /** The value of a live entry; a read counts as use unless `touch` is false. */
  get(key: string, { touch = true }: { touch?: boolean } = {}): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const now = this.now();
    if (now - entry.lastUsedAt > this.options.ttlMs) {
      this.delete(key);
      return undefined;
    }
    if (touch) this.markUsed(key, entry, now);
    return entry.value;
  }

  set(key: string, value: V): void {
    const now = this.now();
    const existing = this.entries.get(key);
    if (existing) {
      existing.value = value;
      this.markUsed(key, existing, now);
      return;
    }
    const group = this.options.groupOf?.(key) ?? '';
    const groupKeys = this.groups.get(group) ?? new Set<string>();
    const maxPerGroup = this.options.maxPerGroup ?? Number.POSITIVE_INFINITY;
    for (const oldest of groupKeys) {
      if (groupKeys.size < maxPerGroup) break;
      this.delete(oldest);
    }
    for (const oldest of this.entries.keys()) {
      if (this.entries.size < this.options.maxEntries) break;
      this.delete(oldest);
    }
    this.entries.set(key, { value, lastUsedAt: now, group });
    groupKeys.add(key);
    this.groups.set(group, groupKeys);
    this.startSweeping();
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    const groupKeys = this.groups.get(entry.group);
    groupKeys?.delete(key);
    if (groupKeys?.size === 0) this.groups.delete(entry.group);
    if (this.entries.size === 0) this.stopSweeping();
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.groups.clear();
    this.stopSweeping();
  }

  /** Removes every expired entry. Runs on the timer; the least recently used entries come first, so it stops early. */
  sweep(now = this.now()): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.lastUsedAt <= this.options.ttlMs) return;
      this.delete(key);
    }
  }

  private markUsed(key: string, entry: Entry<V>, now: number): void {
    entry.lastUsedAt = now;
    // Re-inserted last: Map and Set keep insertion order, so the first keys are the least recently used.
    this.entries.delete(key);
    this.entries.set(key, entry);
    const groupKeys = this.groups.get(entry.group);
    if (groupKeys) {
      groupKeys.delete(key);
      groupKeys.add(key);
    }
  }

  private startSweeping(): void {
    if (this.sweepTimer) return;
    const interval = this.options.sweepIntervalMs ?? Math.min(this.options.ttlMs, 10 * 60 * 1000);
    this.sweepTimer = setInterval(() => this.sweep(), interval);
    this.sweepTimer.unref?.();
  }

  private stopSweeping(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
