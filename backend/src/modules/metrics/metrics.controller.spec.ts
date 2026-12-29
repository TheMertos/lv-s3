import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { MetricsController } from './metrics.controller';
import { MetricsRegistry } from './metrics.registry';

const req = (
  over: Partial<{ auth: string; socket: string; xff: string; ip: string }> = {},
): Request =>
  ({
    headers: {
      ...(over.auth !== undefined ? { authorization: over.auth } : {}),
      ...(over.xff !== undefined ? { 'x-forwarded-for': over.xff } : {}),
    },
    socket: { remoteAddress: over.socket ?? '203.0.113.9' },
    ip: over.ip ?? over.socket ?? '203.0.113.9',
  }) as unknown as Request;

function make(
  token: string | undefined,
  gauges = { freeBytes: 99, openMultipart: 3 },
) {
  const reg = new MetricsRegistry();
  reg.recordRequest('GET', 200, 5);
  const c = new MetricsController(
    {
      get: (k: string) => (k === 'METRICS_TOKEN' ? token : undefined),
    } as never,
    { gauges: async () => gauges } as never,
    reg,
  );
  return c;
}

describe('MetricsController access', () => {
  describe('with METRICS_TOKEN set', () => {
    const c = make('s3cr3t-token-value');

    it('serves the metrics for the exact bearer token', async () => {
      const text = await c.metrics(req({ auth: 'Bearer s3cr3t-token-value' }));
      expect(text).toContain('lvs3_requests_total{method="GET",class="2xx"} 1');
      expect(text).toContain('lvs3_storage_free_bytes 99');
    });

    it.each([
      ['no header', undefined],
      ['wrong token', 'Bearer nope'],
      ['same length wrong token', 'Bearer s3cr3t-token-valuX'],
      ['prefix of the token', 'Bearer s3cr3t'],
      ['token with extra suffix', 'Bearer s3cr3t-token-value-and-more'],
      ['wrong scheme', 's3cr3t-token-value'],
      ['basic scheme', 'Basic czNjcjN0LXRva2VuLXZhbHVl'],
      ['empty bearer', 'Bearer '],
    ])('refuses %s with 401', async (_n, auth) => {
      await expect(c.metrics(req({ auth }))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('does NOT fall back to loopback when a token is configured', async () => {
      await expect(
        c.metrics(req({ socket: '127.0.0.1' })),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('without METRICS_TOKEN', () => {
    const c = make(undefined);

    it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])(
      'serves a request whose SOCKET is loopback (%s)',
      async (addr) => {
        expect(await c.metrics(req({ socket: addr }))).toContain(
          'lvs3_in_flight_requests',
        );
      },
    );

    it('refuses a non-loopback socket', async () => {
      await expect(
        c.metrics(req({ socket: '10.1.2.3' })),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('is not fooled by X-Forwarded-For: 127.0.0.1 from a remote socket', async () => {
      await expect(
        c.metrics(
          req({ socket: '10.1.2.3', xff: '127.0.0.1', ip: '127.0.0.1' }),
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('treats a missing socket address as not loopback', async () => {
      const r = {
        headers: {},
        socket: {},
        ip: '127.0.0.1',
      } as unknown as Request;
      await expect(c.metrics(r)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('an empty METRICS_TOKEN is treated as not set (never as "empty token matches")', async () => {
    const c = make('');
    await expect(c.metrics(req({ auth: 'Bearer ' }))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
