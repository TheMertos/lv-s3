/**
 * Serialises async work per string key inside this process.
 *
 * lv-s3 runs as ONE process on ONE volume (SQLite + files), so an in-process lock is enough to make
 * "check precondition, then rename" atomic with respect to other writers of the same object.
 * A second replica would need a lock file; the deployment is single replica by design.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  /** Runs `fn` after every earlier task for `key` has finished (success or failure). */
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);
    try {
      await previous.catch(() => undefined);
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  /** Number of keys with pending or running work (for tests and metrics). */
  size(): number {
    return this.tails.size;
  }
}
