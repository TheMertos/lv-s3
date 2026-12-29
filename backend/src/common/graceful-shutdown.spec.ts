import * as http from 'http';
import type { AddressInfo } from 'net';
import { ConnectionTracker, drainServer } from './graceful-shutdown';

/** A real HTTP server with a controllable slow handler, so draining is observed rather than assumed. */
function startServer(handler: http.RequestListener): Promise<{
  server: http.Server;
  port: number;
  tracker: ConnectionTracker;
}> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    const tracker = new ConnectionTracker(server); // installed at creation, like main.ts does
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        tracker,
      }),
    );
  });
}

function get(
  port: number,
  path = '/',
  opts: http.RequestOptions = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, ...opts }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
        res.on('aborted', () => reject(new Error('aborted')));
      })
      .on('error', reject);
  });
}

describe('drainServer', () => {
  it('lets an in-flight response finish, then closes, and reports a clean drain', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { server, port, tracker } = await startServer((_req, res) => {
      void gate.then(() => res.end('finished'));
    });
    const inFlight = get(port);
    await new Promise((r) => setTimeout(r, 50)); // the request is now being handled
    const drained = drainServer(server, { graceMs: 5000 }, tracker);
    // new connections are refused once draining started
    await expect(get(port)).rejects.toBeDefined();
    release();
    expect(await inFlight).toEqual({ status: 200, body: 'finished' });
    expect(await drained).toEqual({ forced: false, aborted: 0 });
  });

  it('closes idle keep-alive connections immediately instead of waiting for them', async () => {
    const { server, port, tracker } = await startServer((_req, res) =>
      res.end('ok'),
    );
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    await get(port, '/', { agent }); // leaves one idle keep-alive socket
    const started = Date.now();
    const r = await drainServer(server, { graceMs: 5000 }, tracker);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.forced).toBe(false);
    agent.destroy();
  });

  it('after the grace period it forces remaining connections closed and says so', async () => {
    const { server, port, tracker } = await startServer(() => {
      /* never answers */
    });
    const stuck = get(port).catch((e: Error) => e);
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    const r = await drainServer(server, { graceMs: 300 }, tracker);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(r.forced).toBe(true);
    expect(r.aborted).toBe(1);
    // the client of the stuck request saw its connection cut (an error from Node's http module comes from another
    // realm than jest's sandbox, so check the shape, not instanceof)
    const outcome = await stuck;
    expect(outcome).toMatchObject({
      message: expect.stringMatching(/socket hang up|ECONNRESET|aborted/i),
    });
  });

  it('calling it twice is harmless', async () => {
    const { server, tracker } = await startServer((_req, res) => res.end('ok'));
    const a = await drainServer(server, { graceMs: 500 }, tracker);
    const b = await drainServer(server, { graceMs: 500 }, tracker);
    expect(a.forced).toBe(false);
    expect(b.forced).toBe(false);
  });

  it('works on a server that was never listening', async () => {
    const server = http.createServer();
    expect(await drainServer(server, { graceMs: 100 })).toEqual({
      forced: false,
      aborted: 0,
    });
  });
});
