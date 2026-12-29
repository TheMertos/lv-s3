import { checkHostOrigin } from './host-origin';

const cfg = {
  allowedHosts: ['127.0.0.1:9100', 'localhost:9100', 'mcp.internal:9100'],
  allowedOrigins: ['https://console.internal'],
};

describe('checkHostOrigin', () => {
  it('accepts an allowed Host without an Origin (non-browser client)', () => {
    expect(checkHostOrigin({ host: '127.0.0.1:9100' }, cfg)).toBe(true);
  });

  it('is case-insensitive for the host name', () => {
    expect(checkHostOrigin({ host: 'MCP.Internal:9100' }, cfg)).toBe(true);
  });

  it.each([
    ['unknown host (DNS rebinding)', { host: 'evil.example:9100' }],
    ['missing host', {}],
    ['right name wrong port', { host: '127.0.0.1:9999' }],
    ['host with userinfo', { host: 'a@127.0.0.1:9100' }],
    ['host with a path', { host: '127.0.0.1:9100/x' }],
    ['host list', { host: '127.0.0.1:9100, evil.example' }],
    [
      'array host',
      { host: ['127.0.0.1:9100', 'evil.example'] as unknown as string },
    ],
  ])('rejects %s', (_n, h) => {
    expect(checkHostOrigin(h as Record<string, string>, cfg)).toBe(false);
  });

  it('rejects an Origin that is not allowed, even with an allowed Host', () => {
    expect(
      checkHostOrigin(
        { host: '127.0.0.1:9100', origin: 'https://evil.example' },
        cfg,
      ),
    ).toBe(false);
    expect(
      checkHostOrigin({ host: '127.0.0.1:9100', origin: 'null' }, cfg),
    ).toBe(false);
  });

  it('accepts an allowed Origin', () => {
    expect(
      checkHostOrigin(
        { host: '127.0.0.1:9100', origin: 'https://console.internal' },
        cfg,
      ),
    ).toBe(true);
  });

  it('no origin is allowed by default: any Origin header is rejected', () => {
    expect(
      checkHostOrigin(
        { host: '127.0.0.1:9100', origin: 'http://127.0.0.1:9100' },
        { ...cfg, allowedOrigins: [] },
      ),
    ).toBe(false);
  });
});
