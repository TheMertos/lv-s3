import { mcpTrustProxy, parseMcpConfig, McpConfigError } from './mcp-config';

const T1 = 'a'.repeat(32);
const T2 = 'B1_-'.repeat(10); // 40 chars, url-safe

describe('parseMcpConfig', () => {
  it('is disabled for HTTP when MCP_HTTP_PORT is unset', () => {
    const c = parseMcpConfig({});
    expect(c.http).toBeNull();
    expect(c.readOnly).toBe(false);
  });

  it('refuses to start HTTP without any token', () => {
    expect(() => parseMcpConfig({ MCP_HTTP_PORT: '9100' })).toThrow(
      McpConfigError,
    );
  });

  it('refuses a token shorter than 32 characters', () => {
    expect(() =>
      parseMcpConfig({
        MCP_HTTP_PORT: '9100',
        MCP_TOKENS: `ops:admin:${'x'.repeat(31)}`,
      }),
    ).toThrow(/at least 32/);
  });

  it('the start-up error never contains the token', () => {
    const secret = 'Zq9'.repeat(5); // 15 chars, too short
    try {
      parseMcpConfig({
        MCP_HTTP_PORT: '9100',
        MCP_TOKENS: `ops:admin:${secret}`,
      });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain(secret);
    }
  });

  it('parses id:class:token entries', () => {
    const c = parseMcpConfig({
      MCP_HTTP_PORT: '9100',
      MCP_TOKENS: `ro:read:${T1};ops:admin:${T2}`,
    });
    expect(c.tokens.map((t) => [t.id, t.klass])).toEqual([
      ['ro', 'read'],
      ['ops', 'admin'],
    ]);
  });

  it('rejects an unknown class, a duplicate id and a duplicate token', () => {
    const base = { MCP_HTTP_PORT: '9100' };
    expect(() =>
      parseMcpConfig({ ...base, MCP_TOKENS: `a:root:${T1}` }),
    ).toThrow(/class/);
    expect(() =>
      parseMcpConfig({ ...base, MCP_TOKENS: `a:read:${T1};a:read:${T2}` }),
    ).toThrow(/duplicate/);
    expect(() =>
      parseMcpConfig({ ...base, MCP_TOKENS: `a:read:${T1};b:read:${T1}` }),
    ).toThrow(/duplicate/);
  });

  it('rejects characters outside the URL-safe set in a token', () => {
    expect(() =>
      parseMcpConfig({
        MCP_HTTP_PORT: '9100',
        MCP_TOKENS: `a:read:${'x'.repeat(31)} `,
      }),
    ).toThrow();
    expect(() =>
      parseMcpConfig({
        MCP_HTTP_PORT: '9100',
        MCP_TOKENS: `a:read:${'x'.repeat(31)}:`,
      }),
    ).toThrow();
  });

  it('stdio uses a single local token class from MCP_STDIO_CLASS (default admin is NOT assumed)', () => {
    const c = parseMcpConfig({});
    expect(c.stdioClass).toBe('write');
    expect(parseMcpConfig({ MCP_STDIO_CLASS: 'admin' }).stdioClass).toBe(
      'admin',
    );
    expect(() => parseMcpConfig({ MCP_STDIO_CLASS: 'root' })).toThrow(/class/);
  });

  it('applies bounded defaults and rejects out-of-range numbers', () => {
    const c = parseMcpConfig({});
    expect(c.limits.approvalTtlSec).toBe(300);
    expect(c.limits.presignMaxSec).toBe(3600);
    expect(c.limits.putMaxBytes).toBe(256 * 1024);
    expect(c.limits.textReadMaxBytes).toBe(1024 * 1024);
    expect(c.limits.base64ReadMaxBytes).toBe(256 * 1024);
    expect(c.limits.listMaxKeys).toBe(500);
    expect(c.limits.maxPendingApprovals).toBe(20);
    expect(c.limits.maxDeleteObjects).toBe(1000);
    expect(c.limits.ratePerMin).toBe(120);
    expect(c.limits.authFailLimit).toBe(10);
    expect(c.limits.authFailWindowSec).toBe(300);
    expect(() => parseMcpConfig({ MCP_APPROVAL_TTL_SEC: '0' })).toThrow();
    expect(() => parseMcpConfig({ MCP_APPROVAL_TTL_SEC: '99999' })).toThrow();
    expect(() => parseMcpConfig({ MCP_PRESIGN_MAX_SEC: '700000' })).toThrow();
    expect(() => parseMcpConfig({ MCP_PUT_MAX_BYTES: '-1' })).toThrow();
  });

  it('read-only is a strict boolean switch', () => {
    expect(parseMcpConfig({ MCP_READ_ONLY: 'true' }).readOnly).toBe(true);
    expect(parseMcpConfig({ MCP_READ_ONLY: 'false' }).readOnly).toBe(false);
    expect(() => parseMcpConfig({ MCP_READ_ONLY: 'yes' })).toThrow();
  });

  it('allowed hosts default to loopback names plus the bind port, origins to none', () => {
    const c = parseMcpConfig({
      MCP_HTTP_PORT: '9100',
      MCP_TOKENS: `a:read:${T1}`,
    });
    expect(c.http!.allowedHosts).toEqual(
      expect.arrayContaining(['127.0.0.1:9100', 'localhost:9100']),
    );
    expect(c.http!.allowedOrigins).toEqual([]);
    expect(c.http!.host).toBe('127.0.0.1');
  });

  it('rejects a wildcard in hosts or origins', () => {
    const env = { MCP_HTTP_PORT: '9100', MCP_TOKENS: `a:read:${T1}` };
    expect(() => parseMcpConfig({ ...env, MCP_ALLOWED_HOSTS: '*' })).toThrow(
      /wildcard/,
    );
    expect(() =>
      parseMcpConfig({ ...env, MCP_ALLOWED_ORIGINS: 'https://*.example' }),
    ).toThrow(/wildcard/);
  });
});

describe('mcpTrustProxy', () => {
  it('is off by default and ignores the S3 TRUST_PROXY setting', () => {
    expect(mcpTrustProxy({})).toBe(false);
    expect(mcpTrustProxy({ TRUST_PROXY: '1' })).toBe(false);
    expect(mcpTrustProxy({ MCP_TRUST_PROXY: '0' })).toBe(false);
  });
  it('accepts a hop count and rejects anything else', () => {
    expect(mcpTrustProxy({ MCP_TRUST_PROXY: '2' })).toBe(2);
    for (const bad of ['true', '10', '-1', '1.5', 'yes', '1,2']) {
      expect(() => mcpTrustProxy({ MCP_TRUST_PROXY: bad })).toThrow(
        /hop count/,
      );
    }
  });
});
