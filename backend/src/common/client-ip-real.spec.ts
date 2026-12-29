import * as http from 'http';
import type { AddressInfo } from 'net';
import * as express from 'express';
import type { Request } from 'express';
import { resolveClientIp } from './client-ip';

/**
 * resolveClientIp against a REAL Express app with `trust proxy`, the way main.ts configures it: Express derives
 * req.ip from the RIGHT of X-Forwarded-For, skipping the trusted hops. The previous unit test mocked the
 * request and asserted that the LEFTMOST entry wins, which is the entry the client controls.
 */
async function ipSeenBy(
  trustProxy: boolean | number | undefined,
  headers: Record<string, string>,
  env: string | undefined,
): Promise<string> {
  const app = express();
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
  app.get('/', (req: Request, res) => {
    res.send(resolveClientIp(req, req.socket.remoteAddress));
  });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const prev = process.env.TRUST_PROXY;
  if (env === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = env;
  try {
    return await new Promise<string>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/', headers }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve(b));
        })
        .on('error', reject);
    });
  } finally {
    if (prev === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prev;
    await new Promise((r) => server.close(r));
  }
}

describe('resolveClientIp behind a reverse proxy (real Express trust proxy)', () => {
  it('without TRUST_PROXY the header is ignored and the socket address is used', async () => {
    expect(
      await ipSeenBy(undefined, { 'x-forwarded-for': '6.6.6.6' }, undefined),
    ).toBe('127.0.0.1');
  });

  it('one trusted hop: the entry the proxy appended wins, a forged leftmost entry does not', async () => {
    // Traefik receives "X-Forwarded-For: 6.6.6.6" from the attacker and forwards "6.6.6.6, <real client>"
    expect(
      await ipSeenBy(1, { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }, '1'),
    ).toBe('203.0.113.9');
  });

  it('an attacker rotating a forged header always resolves to the same real client (cannot dodge a lockout)', async () => {
    const seen = new Set<string>();
    for (const forged of [
      '1.1.1.1',
      '2.2.2.2',
      '3.3.3.3, 4.4.4.4',
      '5.5.5.5, 6.6.6.6, 7.7.7.7',
    ]) {
      seen.add(
        await ipSeenBy(1, { 'x-forwarded-for': `${forged}, 203.0.113.9` }, '1'),
      );
    }
    expect([...seen]).toEqual(['203.0.113.9']);
  });

  it('two trusted hops (CDN then ingress) skip both', async () => {
    expect(
      await ipSeenBy(
        2,
        { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 10.1.1.1' },
        '2',
      ),
    ).toBe('203.0.113.9');
  });

  it('a malformed forwarded value never becomes the client identity', async () => {
    const ip = await ipSeenBy(
      1,
      { 'x-forwarded-for': 'not-an-ip; DROP TABLE users' },
      '1',
    );
    expect(ip).not.toContain('DROP');
    expect(ip).toMatch(/^[0-9a-fA-F:.]+$/);
  });

  it('with TRUST_PROXY set but no forwarded header the socket address is used', async () => {
    expect(await ipSeenBy(1, {}, '1')).toBe('127.0.0.1');
  });

  it('is the same value Express computes for the throttler (one definition of "the client")', async () => {
    const app = express();
    app.set('trust proxy', 1);
    let viaExpress = '';
    let viaFn = '';
    app.get('/', (req: Request, res) => {
      viaExpress = req.ip ?? '';
      viaFn = resolveClientIp(req, req.socket.remoteAddress);
      res.end();
    });
    process.env.TRUST_PROXY = '1';
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) =>
      http.get(
        {
          host: '127.0.0.1',
          port,
          headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.9' },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      ),
    );
    delete process.env.TRUST_PROXY;
    await new Promise((r) => server.close(r));
    expect(viaFn).toBe(viaExpress);
    expect(viaFn).toBe('203.0.113.9');
  });
});
