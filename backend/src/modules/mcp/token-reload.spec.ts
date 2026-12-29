import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseMcpConfig, McpConfigError } from './mcp-config';
import { TokenAuthenticator } from './token-auth';
import { startTokenReload } from './token-reload';

const A = 'AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPp'; // 32
const B = 'zyxwvutsrqponmlkjihgfedcba012345'; // 32
const C = 'C1C2C3C4C5C6C7C8C9C0C1C2C3C4C5C6'; // 32

describe('MCP_TOKENS_FILE', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-s3-tok-'));
    file = path.join(dir, 'tokens');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const env = (extra: Record<string, string> = {}) => ({
    MCP_HTTP_PORT: '9100',
    MCP_TOKENS_FILE: file,
    ...extra,
  });

  it('reads tokens from the file (one id:class:token per line, # comments allowed)', () => {
    fs.writeFileSync(file, `# operators\nro:read:${A}\n\nops:admin:${B}\n`);
    const c = parseMcpConfig(env());
    expect(c.tokens.map((t) => t.id)).toEqual(['ro', 'ops']);
  });

  it('refuses to start HTTP when the file is missing, empty or invalid, without printing its content', () => {
    expect(() => parseMcpConfig(env())).toThrow(McpConfigError);
    fs.writeFileSync(file, '\n# nothing\n');
    expect(() => parseMcpConfig(env())).toThrow(/no MCP token/);
    fs.writeFileSync(file, 'ro:read:short');
    try {
      parseMcpConfig(env());
      throw new Error('should throw');
    } catch (e) {
      expect((e as Error).message).not.toContain('short');
      expect((e as Error).message).toMatch(/at least 32/);
    }
  });

  it('MCP_TOKENS and MCP_TOKENS_FILE together are refused (one source of truth)', () => {
    fs.writeFileSync(file, `ro:read:${A}`);
    expect(() => parseMcpConfig(env({ MCP_TOKENS: `x:read:${B}` }))).toThrow(
      /only one/,
    );
  });
});

describe('startTokenReload', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-s3-rel-'));
    file = path.join(dir, 'tokens');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('adds a token and revokes another without a restart', async () => {
    fs.writeFileSync(file, `old:read:${A}`);
    const cfg = parseMcpConfig({
      MCP_HTTP_PORT: '9100',
      MCP_TOKENS_FILE: file,
    });
    const auth = new TokenAuthenticator(cfg.tokens);
    const logs: string[] = [];
    const stop = startTokenReload(
      auth,
      { MCP_TOKENS_FILE: file },
      { intervalMs: 20, log: (m) => logs.push(m) },
    );
    try {
      expect(auth.check(`Bearer ${A}`).ok).toBe(true);
      fs.writeFileSync(file, `new:write:${B}`);
      await sleep(150);
      expect(auth.check(`Bearer ${A}`).ok).toBe(false);
      expect(auth.check(`Bearer ${B}`)).toEqual({
        ok: true,
        id: 'new',
        klass: 'write',
      });
      expect(logs.join(' ')).toMatch(/reloaded/);
      expect(logs.join(' ')).not.toContain(A);
      expect(logs.join(' ')).not.toContain(B);
    } finally {
      stop();
    }
  });

  it('an invalid file keeps the previous tokens and logs a fixed message (never the content)', async () => {
    fs.writeFileSync(file, `old:read:${A}`);
    const auth = new TokenAuthenticator(
      parseMcpConfig({ MCP_HTTP_PORT: '9100', MCP_TOKENS_FILE: file }).tokens,
    );
    const logs: string[] = [];
    const stop = startTokenReload(
      auth,
      { MCP_TOKENS_FILE: file },
      { intervalMs: 20, log: (m) => logs.push(m) },
    );
    try {
      fs.writeFileSync(file, `broken:read:tooshort`);
      await sleep(150);
      expect(auth.check(`Bearer ${A}`).ok).toBe(true);
      expect(logs.join(' ')).toMatch(/rejected/);
      expect(logs.join(' ')).not.toContain('tooshort');
    } finally {
      stop();
    }
  });

  it('an emptied file revokes every token (fail closed)', async () => {
    fs.writeFileSync(file, `old:read:${A}`);
    const auth = new TokenAuthenticator(
      parseMcpConfig({ MCP_HTTP_PORT: '9100', MCP_TOKENS_FILE: file }).tokens,
    );
    const stop = startTokenReload(
      auth,
      { MCP_TOKENS_FILE: file },
      { intervalMs: 20, log: () => undefined },
    );
    try {
      fs.writeFileSync(file, '# all revoked\n');
      await sleep(150);
      expect(auth.check(`Bearer ${A}`).ok).toBe(false);
    } finally {
      stop();
    }
  });

  it('SIGHUP triggers an immediate reload and the handler is removed on stop', async () => {
    fs.writeFileSync(file, `old:read:${A}`);
    const auth = new TokenAuthenticator(
      parseMcpConfig({ MCP_HTTP_PORT: '9100', MCP_TOKENS_FILE: file }).tokens,
    );
    const before = process.listenerCount('SIGHUP');
    const stop = startTokenReload(
      auth,
      { MCP_TOKENS_FILE: file },
      { intervalMs: 60_000, log: () => undefined },
    );
    try {
      expect(process.listenerCount('SIGHUP')).toBe(before + 1);
      fs.writeFileSync(file, `new:read:${B}`);
      process.emit('SIGHUP');
      await sleep(50);
      expect(auth.check(`Bearer ${B}`).ok).toBe(true);
    } finally {
      stop();
    }
    expect(process.listenerCount('SIGHUP')).toBe(before);
  });

  it('with MCP_TOKENS (no file) there is nothing to reload and no handler is installed', () => {
    const before = process.listenerCount('SIGHUP');
    const stop = startTokenReload(
      new TokenAuthenticator([]),
      { MCP_TOKENS: `x:read:${C}` },
      { log: () => undefined },
    );
    expect(process.listenerCount('SIGHUP')).toBe(before);
    stop();
  });
});
