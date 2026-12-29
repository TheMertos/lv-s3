/**
 * Failed-authentication counter per client address. In memory on purpose: it protects one process, costs no database
 * write per attempt (an attacker must not be able to turn a flood of bad tokens into a flood of SQLite writes) and is
 * bounded, so a flood of distinct addresses cannot grow it.
 */
type Entry = { failures: number; firstAt: number; lockedUntil: number };

export class AuthLockout {
  private readonly map = new Map<string, Entry>();
  private readonly clock: () => number;

  constructor(
    private readonly opts: {
      limit: number;
      windowSec: number;
      clock?: () => number;
      maxKeys?: number;
    },
  ) {
    this.clock = opts.clock ?? Date.now;
  }

  isLocked(key: string): boolean {
    const e = this.map.get(key);
    if (!e) return false;
    if (e.lockedUntil > this.clock()) return true;
    if (this.clock() - e.firstAt > this.opts.windowSec * 1000)
      this.map.delete(key);
    return false;
  }

  /** @returns `justLocked` is true exactly once, when this failure made the address reach the limit. */
  recordFailure(key: string): { justLocked: boolean } {
    const now = this.clock();
    const windowMs = this.opts.windowSec * 1000;
    let e = this.map.get(key);
    if (e && e.lockedUntil <= now && now - e.firstAt > windowMs) {
      this.map.delete(key);
      e = undefined;
    }
    if (!e) {
      this.makeRoom();
      e = { failures: 0, firstAt: now, lockedUntil: 0 };
      this.map.set(key, e);
    }
    if (e.lockedUntil > now) return { justLocked: false };
    e.failures++;
    if (e.failures >= this.opts.limit) {
      e.lockedUntil = now + windowMs;
      return { justLocked: true };
    }
    return { justLocked: false };
  }

  size(): number {
    return this.map.size;
  }

  /** Evicts expired and unlocked entries first; a locked address is evicted only when nothing else is left. */
  private makeRoom(): void {
    const max = this.opts.maxKeys ?? 10_000;
    if (this.map.size < max) return;
    const now = this.clock();
    for (const [k, v] of this.map) {
      if (v.lockedUntil <= now && now - v.firstAt > this.opts.windowSec * 1000)
        this.map.delete(k);
    }
    for (const [k, v] of this.map) {
      if (this.map.size < max) return;
      if (v.lockedUntil <= now) this.map.delete(k);
    }
    while (this.map.size >= max) {
      const first = this.map.keys().next().value as string | undefined;
      if (first === undefined) break;
      this.map.delete(first);
    }
  }
}
