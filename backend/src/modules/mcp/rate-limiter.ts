/**
 * Sliding-window limiter, one window per key (token id). Memory is bounded: at most `maxKeys` keys are tracked and
 * a key's timestamps are capped at `perMin`, so neither a flood of calls nor a flood of distinct keys can grow it.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly opts: {
      perMin: number;
      clock?: () => number;
      maxKeys?: number;
    },
  ) {}

  /** @returns true when the call is allowed (and counted), false when the key is over its budget. */
  allow(key: string): boolean {
    const now = (this.opts.clock ?? Date.now)();
    const cutoff = now - 60_000;
    let list = this.hits.get(key);
    if (!list) {
      if (this.hits.size >= (this.opts.maxKeys ?? 1000)) this.evict(cutoff);
      list = [];
      this.hits.set(key, list);
    }
    while (list.length > 0 && list[0]! <= cutoff) list.shift();
    if (list.length >= this.opts.perMin) return false;
    list.push(now);
    return true;
  }

  private evict(cutoff: number): void {
    for (const [k, v] of this.hits) {
      if (v.length === 0 || v[v.length - 1]! <= cutoff) this.hits.delete(k);
    }
    if (this.hits.size >= (this.opts.maxKeys ?? 1000)) {
      // still full of active keys: drop the oldest-inserted one rather than grow
      const first = this.hits.keys().next().value as string | undefined;
      if (first !== undefined) this.hits.delete(first);
    }
  }
}
