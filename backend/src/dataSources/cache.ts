/**
 * Small in-memory TTL cache with request coalescing, so repeated questions
 * within a source's cache time do not call the external server again, and
 * concurrent questions share one fetch.
 *
 * Per process: with several API instances each keeps its own copy.
 */
type Entry<T> = { value: T; expiresAt: number; size: number };

export class TtlCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();
  private totalSize = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxTotalSize: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.delete(key);
      return undefined;
    }
    // Refresh recency (Map keeps insertion order: oldest first).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number, size: number): void {
    this.delete(key);
    if (ttlMs <= 0 || size > this.maxTotalSize) return;
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs, size });
    this.totalSize += size;
    for (const [oldest] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.totalSize <= this.maxTotalSize) break;
      this.delete(oldest);
    }
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.totalSize -= entry.size;
    this.entries.delete(key);
  }

  /** Drops every entry whose key starts with `prefix` (e.g. one source's versions). */
  deletePrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.delete(key);
    }
  }

  /**
   * Returns the cached value, or runs `load` once even when called
   * concurrently. Failures are not cached.
   */
  async getOrLoad(
    key: string,
    load: () => Promise<{ value: T; ttlMs: number; size: number }>,
  ): Promise<{ value: T; hit: boolean }> {
    const cached = this.get(key);
    if (cached !== undefined) return { value: cached, hit: true };
    const pending = this.inflight.get(key);
    if (pending) return { value: await pending, hit: true };
    const promise = load().then(({ value, ttlMs, size }) => {
      this.set(key, value, ttlMs, size);
      return value;
    });
    this.inflight.set(key, promise);
    try {
      return { value: await promise, hit: false };
    } finally {
      this.inflight.delete(key);
    }
  }
}

/**
 * Caps outbound requests per data source per minute (fixed window), so the
 * assistant never floods the owner's server.
 */
export class SourceRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records one request; false when the source is over its limit. */
  take(sourceKey: string, limit: number): boolean {
    const now = this.now();
    if (this.windows.size > 10_000) this.prune(now);
    const window = this.windows.get(sourceKey);
    if (!window || now - window.start >= this.windowMs) {
      this.windows.set(sourceKey, { start: now, count: 1 });
      return true;
    }
    if (window.count >= limit) return false;
    window.count++;
    return true;
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
  }
}
