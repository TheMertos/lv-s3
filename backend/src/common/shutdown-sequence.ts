import { setDraining } from './draining';
import type { ConnectionTracker, DrainResult } from './graceful-shutdown';

export type ShutdownOptions = {
  servers: { name: string; tracker: ConnectionTracker }[];
  /** Time between "readiness fails" and "stop accepting", so the load balancer notices first. */
  noticeDelayMs: number;
  /** How long in-flight requests may keep running before connections are cut. */
  graceMs: number;
  sleep: (ms: number) => Promise<void>;
  /** Closes the Nest applications (database connections etc.) after the HTTP servers are drained. */
  closeApps: () => Promise<void>;
  log: (message: string) => void;
};

let inProgress: Promise<Record<string, DrainResult>> | null = null;

/**
 * Shutdown order for a rolling restart:
 *  1. readiness starts failing (`draining` flag),
 *  2. wait `noticeDelayMs` so the load balancer takes the pod out of rotation while it still serves,
 *  3. stop accepting, close idle sockets, let in-flight downloads/uploads finish (up to `graceMs`),
 *  4. close the applications (database).
 * A second call while a shutdown is running returns the same promise.
 */
export function runShutdown(
  opts: ShutdownOptions,
): Promise<Record<string, DrainResult>> {
  if (inProgress) return inProgress;
  inProgress = (async () => {
    setDraining(true);
    opts.log('shutdown: draining, readiness now failing');
    await opts.sleep(opts.noticeDelayMs);
    const results: Record<string, DrainResult> = {};
    await Promise.all(
      opts.servers.map(async (s) => {
        const r = await s.tracker.drain({ graceMs: opts.graceMs });
        results[s.name] = r;
        opts.log(
          `shutdown: ${s.name} closed${r.forced ? `, ${r.aborted} request(s) cut off after ${opts.graceMs} ms` : ', all requests finished'}`,
        );
      }),
    );
    try {
      await opts.closeApps();
    } catch (e) {
      opts.log(`shutdown: close of the applications failed: ${String(e)}`);
    }
    return results;
  })().finally(() => {
    inProgress = null;
  });
  return inProgress;
}
