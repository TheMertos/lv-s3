import { TokenAuthenticator } from './token-auth';
import { parseMcpConfig } from './mcp-config';

const A = 'AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPp'; // 32
const B = 'zyxwvutsrqponmlkjihgfedcba012345'; // 32

function auth(extra: Record<string, string> = {}) {
  const cfg = parseMcpConfig({
    MCP_HTTP_PORT: '9100',
    MCP_TOKENS: `ro:read:${A};ops:admin:${B}`,
    ...extra,
  });
  return new TokenAuthenticator(cfg.tokens);
}

describe('TokenAuthenticator', () => {
  it('accepts a configured token and returns its id and class', () => {
    expect(auth().check(`Bearer ${A}`)).toEqual({
      ok: true,
      id: 'ro',
      klass: 'read',
    });
    expect(auth().check(`Bearer ${B}`)).toEqual({
      ok: true,
      id: 'ops',
      klass: 'admin',
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['no scheme', A],
    ['wrong scheme', `Basic ${A}`],
    [
      'lowercase scheme is still a scheme but wrong token',
      `bearer ${A.slice(1)}x`,
    ],
    ['wrong token same length', `Bearer ${'q'.repeat(32)}`],
    ['prefix of a valid token', `Bearer ${A.slice(0, 31)}`],
    ['valid token plus suffix', `Bearer ${A}x`],
    ['two tokens', `Bearer ${A} ${B}`],
    ['trailing space', `Bearer ${A} `],
    ['array (duplicated header)', [`Bearer ${A}`, `Bearer ${A}`]],
  ])('rejects %s', (_n, header) => {
    const r = auth().check(header as string | string[] | undefined);
    expect(r.ok).toBe(false);
  });

  it('a rejected result carries no information about why', () => {
    const a = auth().check(undefined);
    const b = auth().check(`Bearer ${'q'.repeat(32)}`);
    const c = auth().check(`Bearer ${A.slice(0, 5)}`);
    expect(a).toEqual({ ok: false });
    expect(b).toEqual({ ok: false });
    expect(c).toEqual({ ok: false });
  });

  it('compares against every configured token (no early exit on a match)', () => {
    const a = auth();
    const calls: string[] = [];
    a.onCompare = (id) => calls.push(id);
    a.check(`Bearer ${A}`);
    expect(calls.sort()).toEqual(['ops', 'ro']);
  });

  it('uses a timing-safe comparison of fixed-length digests', () => {
    const a = auth();
    let used = 0;
    a.onTimingSafe = () => used++;
    a.check(`Bearer ${'q'.repeat(7)}`); // very different length
    a.check(`Bearer ${A}`);
    // one timingSafeEqual per configured token per check, regardless of length
    expect(used).toBe(4);
  });

  it('reload swaps the token set: an old token stops working, a new one starts', () => {
    const a = auth();
    const C = 'C'.repeat(32);
    a.reload(
      parseMcpConfig({
        MCP_HTTP_PORT: '9100',
        MCP_TOKENS: `ops:admin:${B};new:write:${C}`,
      }).tokens,
    );
    expect(a.check(`Bearer ${A}`).ok).toBe(false);
    expect(a.check(`Bearer ${C}`)).toEqual({
      ok: true,
      id: 'new',
      klass: 'write',
    });
    expect(a.check(`Bearer ${B}`).ok).toBe(true);
  });

  it('does not expose tokens through JSON or string conversion', () => {
    const a = auth();
    expect(JSON.stringify(a)).not.toContain(A);
    expect(String(a)).not.toContain(A);
    expect(JSON.stringify(a.describe())).not.toContain(A);
  });
});
