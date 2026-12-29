import * as http from 'http';
import type { AddressInfo } from 'net';
import { isDraining, setDraining } from './draining';
import { ConnectionTracker } from './graceful-shutdown';
import { runShutdown } from './shutdown-sequence';

function start(handler: http.RequestListener) {
  return new Promise<{
    server: http.Server;
    port: number;
    tracker: ConnectionTracker;
  }>((resolve) => {
    const server = http.createServer(handler);
    const tracker = new ConnectionTracker(server);
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        tracker,
      }),
    );
  });
}

describe('runShutdown', () => {
  afterEach(() => setDraining(false));

  it('runs in order: draining flag, notice delay, drain both servers, then close the apps', async () => {
    const order: string[] = [];
    const a = await start((_q, r) => r.end('a'));
    const b = await start((_q, r) => r.end('b'));
    const wasDrainingAtDelay: boolean[] = [];
    const result = await runShutdown({
      servers: [
        { name: 'admin', tracker: a.tracker },
        { name: 's3', tracker: b.tracker },
      ],
      noticeDelayMs: 20,
      graceMs: 1000,
      sleep: async () => {
        wasDrainingAtDelay.push(isDraining());
        order.push('notice-delay');
      },
      closeApps: async () => {
        order.push('close-apps');
      },
      log: (m) => order.push(`log:${m.split(' ')[0]}`),
    });
    expect(wasDrainingAtDelay).toEqual([true]); // readiness is already failing while we wait
    expect(order.indexOf('notice-delay')).toBeLessThan(
      order.indexOf('close-apps'),
    );
    expect(a.server.listening).toBe(false);
    expect(b.server.listening).toBe(false);
    expect(result).toEqual({
      admin: { forced: false, aborted: 0 },
      s3: { forced: false, aborted: 0 },
    });
  });

  it('keeps serving an in-flight request during the notice delay and the drain', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = await start((_q, res) => {
      void gate.then(() => res.end('long download finished'));
    });
    const inFlight = new Promise<string>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: s.port }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve(b));
          res.on('aborted', () => reject(new Error('aborted')));
        })
        .on('error', reject);
    });
    await new Promise((r) => setTimeout(r, 30));
    const done = runShutdown({
      servers: [{ name: 's3', tracker: s.tracker }],
      noticeDelayMs: 50,
      graceMs: 5000,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      closeApps: async () => undefined,
      log: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(isDraining()).toBe(true);
    release();
    expect(await inFlight).toBe('long download finished');
    expect((await done).s3).toEqual({ forced: false, aborted: 0 });
  });

  it('a failure closing the apps is reported but does not stop the process from finishing the sequence', async () => {
    const s = await start((_q, r) => r.end('x'));
    const logs: string[] = [];
    await expect(
      runShutdown({
        servers: [{ name: 's3', tracker: s.tracker }],
        noticeDelayMs: 0,
        graceMs: 500,
        sleep: async () => undefined,
        closeApps: async () => {
          throw new Error('db busy');
        },
        log: (m) => logs.push(m),
      }),
    ).resolves.toBeDefined();
    expect(logs.join('\n')).toMatch(/close.*failed|failed.*close/i);
  });

  it('is safe to call twice: the second call does not start a second sequence', async () => {
    const s = await start((_q, r) => r.end('x'));
    let closes = 0;
    const opts = {
      servers: [{ name: 's3', tracker: s.tracker }],
      noticeDelayMs: 0,
      graceMs: 500,
      sleep: async () => undefined,
      closeApps: async () => {
        closes++;
      },
      log: () => undefined,
    };
    await Promise.all([runShutdown(opts), runShutdown(opts)]);
    expect(closes).toBe(1);
  });
});
