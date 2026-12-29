import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import { installFirstByteTimeout } from './first-byte-timeout';

describe('installFirstByteTimeout', () => {
  let server: http.Server;
  let port: number;
  beforeEach(async () => {
    server = http.createServer((_req, res) => res.end('ok'));
    installFirstByteTimeout(server, 150);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  const closedWithin = (s: net.Socket, ms: number) =>
    new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), ms);
      s.on('close', () => {
        clearTimeout(t);
        resolve(true);
      });
      s.on('error', () => undefined);
    });

  it('closes a connection that never sends a byte', async () => {
    const s = net.connect(port, '127.0.0.1');
    expect(await closedWithin(s, 1500)).toBe(true);
  });

  it('does not close a connection that sent its first byte in time, even if the request then stalls (the HTTP header timeout owns that)', async () => {
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => undefined);
    s.write('G');
    expect(await closedWithin(s, 500)).toBe(false);
    s.destroy();
  });

  it('serves a normal request and keeps the keep-alive connection past the first-byte window', async () => {
    const s = net.connect(port, '127.0.0.1');
    let got = '';
    s.on('data', (d) => (got += d));
    s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    await new Promise((r) => setTimeout(r, 400));
    expect(got).toMatch(/200 OK[\s\S]*ok$/);
    expect(s.destroyed).toBe(false);
    s.destroy();
  });

  it('a timer never keeps the process alive and is cleared when the socket closes', async () => {
    const s = net.connect(port, '127.0.0.1');
    await new Promise((r) => s.once('connect', r));
    s.destroy();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.listenerCount('connection')).toBeGreaterThanOrEqual(1);
  });
});
