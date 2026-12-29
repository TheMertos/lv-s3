import { Request } from 'express';

jest.mock('../config/validate-env', () => ({
  ...jest.requireActual('../config/validate-env'),
  trustProxySetting: jest.fn(),
}));

import { trustProxySetting } from '../config/validate-env';
import { resolveClientIp } from './client-ip';

describe('resolveClientIp', () => {
  const mockTrust = trustProxySetting as jest.MockedFunction<
    typeof trustProxySetting
  >;

  afterEach(() => {
    mockTrust.mockReset();
  });

  it('uses fallback IP when trust proxy is disabled', () => {
    mockTrust.mockReturnValue(undefined);
    const req = {
      headers: { 'x-forwarded-for': '1.2.3.4' },
      ip: '10.0.0.1',
    } as unknown as Request;
    expect(resolveClientIp(req, '127.0.0.1')).toBe('127.0.0.1');
  });

  it('with trust proxy it returns what Express derived (req.ip), never the raw header: the leftmost X-Forwarded-For entry is attacker controlled', () => {
    mockTrust.mockReturnValue(1);
    const req = {
      headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' },
      ip: '10.0.0.1', // what Express computes from the right of the header for one trusted hop
    } as unknown as Request;
    expect(resolveClientIp(req, '127.0.0.1')).toBe('10.0.0.1');
    expect(resolveClientIp(req, '127.0.0.1')).not.toBe('1.2.3.4');
  });

  it('with trust proxy but an unusable req.ip it falls back to the socket address', () => {
    mockTrust.mockReturnValue(1);
    for (const ip of [undefined, '', 'not-an-ip', 'x; DROP TABLE y']) {
      const req = { headers: {}, ip } as unknown as Request;
      expect(resolveClientIp(req, '127.0.0.1')).toBe('127.0.0.1');
    }
  });

  it('accepts IPv6 and IPv4-mapped IPv6 results', () => {
    mockTrust.mockReturnValue(1);
    expect(
      resolveClientIp(
        { headers: {}, ip: '2001:db8::1' } as unknown as Request,
        '127.0.0.1',
      ),
    ).toBe('2001:db8::1');
    expect(
      resolveClientIp(
        { headers: {}, ip: '::ffff:203.0.113.9' } as unknown as Request,
        '127.0.0.1',
      ),
    ).toBe('::ffff:203.0.113.9');
  });
});
