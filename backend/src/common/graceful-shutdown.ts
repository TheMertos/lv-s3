import * as http from 'http';
import type { Socket } from 'net';

export type DrainResult = {
  /** true when the grace period ran out and remaining connections were closed forcibly. */
  forced: boolean;
  /** Number of requests that were still being served when the connections were forced closed. */
  aborted: number;
};

/**
 * Tracks requests that are being served on an HTTP server. It must be installed when the server is created:
 * a request that started BEFORE shutdown began cannot be discovered afterwards (Node does not expose it), and
 * those are exactly the downloads and uploads a rolling restart must not cut off.
 */
export class ConnectionTracker {
  private inFlight = 0;
  private draining = false;

  constructor(private readonly server: http.Server) {
    server.on('request', (_req, res) => {
      this.inFlight++;
      const sock: Socket | null = res.socket;
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        this.inFlight--;
        // The answer is complete. While draining, do not leave the connection idling in keep-alive: an idle
        // socket would hold server.close() open until its timeout and eat the grace period.
        if (this.draining && res.writableFinished) sock?.end();
      };
      res.once('finish', settle);
      res.once('close', settle);
    });
  }

  /** Requests currently being served. */
  get active(): number {
    return this.inFlight;
  }

  /**
   * Stops accepting connections, closes idle sockets, lets in-flight requests finish and, after `graceMs`,
   * closes whatever is left. Resolves when the server is closed. Idempotent.
   */
  drain(opts: { graceMs: number }): Promise<DrainResult> {
    const server = this.server;
    return new Promise((resolve) => {
      if (!server.listening) {
        resolve({ forced: false, aborted: 0 });
        return;
      }
      this.draining = true;
      let forced = false;
      let aborted = 0;
      const timer = setTimeout(() => {
        forced = true;
        aborted = this.inFlight;
        server.closeAllConnections();
      }, opts.graceMs);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve({ forced, aborted });
      });
      server.closeIdleConnections();
    });
  }
}

/** One-shot drain through a tracker (create the tracker with the server so in-flight requests are counted). */
export function drainServer(
  server: http.Server,
  opts: { graceMs: number },
  tracker: ConnectionTracker = new ConnectionTracker(server),
): Promise<DrainResult> {
  return tracker.drain(opts);
}
