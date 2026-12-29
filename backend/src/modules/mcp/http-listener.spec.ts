import * as request from 'supertest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseMcpConfig } from './mcp-config';
import { TokenAuthenticator } from './token-auth';
import { ToolRegistry, type ToolDef } from './tool-registry';
import { McpMetrics } from './mcp-metrics';
import { RateLimiter } from './rate-limiter';
import { AuthLockout } from './auth-lockout';
import { createMcpHttpApp, type McpHttpDeps } from './http-listener';

const RO = 'ReadOnlyToken_0123456789abcdefghijkl'; // 36
const AD = 'AdminToken_0123456789abcdefghijklmnop'; // 37
const ENV = {
  MCP_HTTP_PORT: '9100',
  MCP_TOKENS: `ro:read:${RO};ops:admin:${AD}`,
  MCP_ALLOWED_ORIGINS: 'https://console.internal',
  MCP_AUTH_FAIL_LIMIT: '4',
};

type Audit = {
  action: string;
  actorName?: string | null;
  metadata?: Record<string, unknown>;
}[];

function build(
  over: { env?: Record<string, string>; trustProxy?: number | false } = {},
) {
  const cfg = parseMcpConfig({ ...ENV, ...(over.env ?? {}) });
  const audits: Audit = [];
  const metrics = new McpMetrics();
  let now = 1_000_000;
  const handler = jest.fn(async (_c: unknown, a: { a: string }) => ({
    echoed: a.a,
  }));
  const tools: ToolDef[] = [
    {
      name: 'read_thing',
      klass: 'read',
      mutating: false,
      description: 'r',
      input: z.object({ a: z.string().max(10) }).strict(),
      handler,
    },
    {
      name: 'admin_thing',
      klass: 'admin',
      mutating: true,
      description: 'a',
      input: z.object({}).strict(),
      handler: async () => ({ done: true }),
    },
  ];
  const registry = new ToolRegistry({
    readOnly: false,
    audit: { record: async (e) => void audits.push(e as Audit[number]) },
    metrics,
    rate: new RateLimiter({ perMin: 1000, clock: () => now }),
    clock: () => now,
  });
  registry.registerAll(tools);
  const deps: McpHttpDeps = {
    cfg,
    auth: new TokenAuthenticator(cfg.tokens),
    registry,
    lockout: new AuthLockout({
      limit: cfg.limits.authFailLimit,
      windowSec: cfg.limits.authFailWindowSec,
      clock: () => now,
    }),
    metrics,
    audit: { record: async (e) => void audits.push(e as Audit[number]) },
    trustProxy: over.trustProxy ?? false,
    version: '0.4.0-test',
  };
  const app = createMcpHttpApp(deps);
  return {
    app,
    deps,
    audits,
    metrics,
    handler,
    advance: (ms: number) => (now += ms),
  };
}

const H = {
  Host: '127.0.0.1:9100',
  Accept: 'application/json, text/event-stream',
};
const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  },
};
const post = (
  app: http.RequestListener,
  headers: Record<string, string>,
  body: unknown = INIT,
) =>
  request(app)
    .post('/mcp')
    .set({ ...H, 'Content-Type': 'application/json', ...headers })
    .send(body as object);

describe('MCP HTTP listener', () => {
  describe('authentication', () => {
    it('accepts a valid token and answers the initialize request', async () => {
      const { app } = build();
      const r = await post(app, { Authorization: `Bearer ${RO}` });
      expect(r.status).toBe(200);
      expect(r.body.result.serverInfo.name).toBe('lv-s3');
    });

    it('rejects every kind of bad credential with the SAME status, headers and body', async () => {
      const { app } = build({ env: { MCP_AUTH_FAIL_LIMIT: '1000' } });
      const bad: Record<string, string>[] = [
        {},
        { Authorization: '' },
        { Authorization: RO },
        { Authorization: `Basic ${RO}` },
        { Authorization: `Bearer ${'q'.repeat(36)}` },
        { Authorization: `Bearer ${RO.slice(0, 30)}` },
        { Authorization: `Bearer ${RO}x` },
        { Authorization: `Bearer  ${RO}` },
        { Authorization: `bearer ${RO}` },
        { Authorization: `Bearer ${RO}, Bearer ${AD}` },
      ];
      const seen = new Set<string>();
      for (const h of bad) {
        const r = await post(app, h);
        expect(r.status).toBe(401);
        seen.add(
          JSON.stringify([
            r.status,
            r.headers['www-authenticate'],
            r.headers['content-type'],
            r.text,
          ]),
        );
      }
      expect(seen.size).toBe(1);
    });

    it('a token in the query string or the body is not accepted', async () => {
      const { app } = build();
      const q = await request(app)
        .post(`/mcp?access_token=${RO}&token=${RO}`)
        .set({ ...H, 'Content-Type': 'application/json' })
        .send(INIT);
      expect(q.status).toBe(401);
      const b = await post(app, {}, { ...INIT, token: RO });
      expect(b.status).toBe(401);
    });

    it('a duplicated Authorization header is not accepted', async () => {
      const { app } = build();
      const addr = await listen(app);
      try {
        const status = await rawRequest(addr.port, [
          'POST /mcp HTTP/1.1',
          'Host: 127.0.0.1:9100',
          `Authorization: Bearer ${RO}`,
          `Authorization: Bearer ${RO}`,
          'Content-Type: application/json',
          'Accept: application/json, text/event-stream',
          `Content-Length: ${JSON.stringify(INIT).length}`,
          'Connection: close',
          '',
          JSON.stringify(INIT),
        ]);
        expect(status).toBe(401);
      } finally {
        addr.close();
      }
    });

    it('the 401 never contains a token, and carries no-store', async () => {
      const { app } = build();
      const r = await post(app, { Authorization: `Bearer ${RO}x` });
      expect(r.text).not.toContain(RO);
      expect(r.headers['cache-control']).toMatch(/no-store/);
      expect(r.headers['www-authenticate']).toMatch(/^Bearer/);
    });
  });

  describe('Host and Origin (DNS rebinding)', () => {
    it('an unknown Host is refused before authentication, even with a valid token', async () => {
      const { app } = build();
      const r = await post(app, {
        Authorization: `Bearer ${RO}`,
        Host: 'evil.example:9100',
      });
      expect(r.status).toBe(403);
    });

    it('a duplicated Host header is refused even when the first one is allowed (Node would silently drop the second)', async () => {
      const { app } = build();
      const addr = await listen(app);
      try {
        const body = JSON.stringify(INIT);
        const status = await rawRequest(addr.port, [
          'POST /mcp HTTP/1.1',
          'Host: 127.0.0.1:9100',
          'Host: evil.example',
          `Authorization: Bearer ${RO}`,
          'Content-Type: application/json',
          'Accept: application/json, text/event-stream',
          `Content-Length: ${body.length}`,
          'Connection: close',
          '',
          body,
        ]);
        expect(status).toBe(403);
      } finally {
        addr.close();
      }
    });

    it('a request without a valid token and with a bad Host does not count as a failed login', async () => {
      const { app, deps } = build();
      for (let i = 0; i < 10; i++) await post(app, { Host: 'evil.example' });
      expect(deps.lockout.isLocked('::ffff:127.0.0.1')).toBe(false);
      expect(deps.lockout.isLocked('127.0.0.1')).toBe(false);
    });

    it('an Origin that is not allowed is refused; an allowed one passes; no CORS header is ever sent', async () => {
      const { app } = build();
      const bad = await post(app, {
        Authorization: `Bearer ${RO}`,
        Origin: 'https://evil.example',
      });
      expect(bad.status).toBe(403);
      const ok = await post(app, {
        Authorization: `Bearer ${RO}`,
        Origin: 'https://console.internal',
      });
      expect(ok.status).toBe(200);
      for (const r of [bad, ok]) {
        expect(
          Object.keys(r.headers).filter((k) => k.startsWith('access-control-')),
        ).toEqual([]);
      }
    });

    it('a preflight OPTIONS is not answered with CORS permission', async () => {
      const { app } = build();
      const r = await request(app).options('/mcp').set({
        Host: '127.0.0.1:9100',
        Origin: 'https://console.internal',
        'Access-Control-Request-Method': 'POST',
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('lockout of failed authentication', () => {
    it('answers 429 after the limit, also for a valid token from that address, without comparing', async () => {
      const { app, deps, metrics } = build();
      const compare = jest.fn();
      deps.auth.onCompare = compare;
      for (let i = 0; i < 4; i++)
        expect(
          (
            await post(app, {
              Authorization: 'Bearer wrongwrongwrongwrongwrongwrongwrong',
            })
          ).status,
        ).toBe(401);
      compare.mockClear();
      const locked = await post(app, { Authorization: `Bearer ${RO}` });
      expect(locked.status).toBe(429);
      expect(locked.headers['retry-after']).toBeDefined();
      expect(compare).not.toHaveBeenCalled();
      expect(metrics.render()).toMatch(/lvs3_mcp_lockouts_total [1-9]/);
      expect(metrics.render()).toMatch(/lvs3_mcp_auth_failures_total 4/);
    });

    it('the lock ends with the window', async () => {
      const { app, advance } = build();
      for (let i = 0; i < 4; i++)
        await post(app, {
          Authorization: 'Bearer wrongwrongwrongwrongwrongwrongwrong',
        });
      expect((await post(app, { Authorization: `Bearer ${RO}` })).status).toBe(
        429,
      );
      advance(301_000);
      expect((await post(app, { Authorization: `Bearer ${RO}` })).status).toBe(
        200,
      );
    });

    it('writes ONE audit row when an address becomes locked, never containing a token', async () => {
      const { app, audits } = build();
      for (let i = 0; i < 8; i++)
        await post(app, {
          Authorization: `Bearer wrong${i}wrongwrongwrongwrongwrongwrong`,
        });
      const rows = audits.filter((a) => a.action === 'MCP_AUTH_LOCKOUT');
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toMatch(/wrong\dwrong/);
    });

    it('with no trusted proxy a forged X-Forwarded-For does not escape the lockout', async () => {
      const { app } = build({ trustProxy: false });
      for (let i = 0; i < 4; i++)
        await post(app, {
          Authorization: 'Bearer wrongwrongwrongwrongwrongwrongwrong',
          'X-Forwarded-For': `10.0.0.${i}`,
        });
      expect(
        (
          await post(app, {
            Authorization: `Bearer ${RO}`,
            'X-Forwarded-For': '10.9.9.9',
          })
        ).status,
      ).toBe(429);
    });

    it('behind one trusted proxy the address appended by the proxy is used, not the left-most forged one', async () => {
      const { app } = build({ trustProxy: 1 });
      for (let i = 0; i < 4; i++)
        await post(app, {
          Authorization: 'Bearer wrongwrongwrongwrongwrongwrongwrong',
          'X-Forwarded-For': `6.6.6.${i}, 203.0.113.7`,
        });
      // same real client (appended), different forged prefix: still locked
      expect(
        (
          await post(app, {
            Authorization: `Bearer ${RO}`,
            'X-Forwarded-For': '9.9.9.9, 203.0.113.7',
          })
        ).status,
      ).toBe(429);
      // a different real client is not affected
      expect(
        (
          await post(app, {
            Authorization: `Bearer ${RO}`,
            'X-Forwarded-For': '1.1.1.1, 203.0.113.99',
          })
        ).status,
      ).toBe(200);
    });
  });

  describe('HTTP hygiene', () => {
    it('only POST /mcp exists: GET, DELETE, PUT and other paths are refused after authentication', async () => {
      const { app } = build();
      const auth = { Authorization: `Bearer ${RO}`, ...H };
      expect((await request(app).get('/mcp').set(auth)).status).toBe(405);
      expect((await request(app).delete('/mcp').set(auth)).status).toBe(405);
      expect((await request(app).put('/mcp').set(auth)).status).toBe(405);
      for (const p of [
        '/',
        '/mcp/',
        '/mcp/x',
        '/health',
        '/metrics',
        '/admin',
      ]) {
        const r = await request(app).post(p).set(auth).send({});
        expect([401, 404]).toContain(r.status);
      }
    });

    it('unauthenticated requests learn nothing about methods or paths: always the same 401', async () => {
      const { app } = build();
      const a = await request(app).get('/mcp').set(H);
      const b = await request(app).post('/nothing').set(H);
      expect(a.status).toBe(401);
      expect(b.status).toBe(401);
      expect(a.text).toBe(b.text);
    });

    it('rejects a body above the limit with 413 before the tool layer, and a non-JSON content type with 415', async () => {
      const { app, handler } = build();
      const big = 'x'.repeat(2 * 1024 * 1024);
      const r = await post(
        app,
        { Authorization: `Bearer ${RO}` },
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read_thing', arguments: { a: big } },
        },
      );
      expect(r.status).toBe(413);
      expect(handler).not.toHaveBeenCalled();
      const t = await request(app)
        .post('/mcp')
        .set({
          ...H,
          Authorization: `Bearer ${RO}`,
          'Content-Type': 'text/plain',
        })
        .send('hello');
      expect(t.status).toBe(415);
    });

    it('malformed JSON is a JSON-RPC parse error, without echoing the input', async () => {
      const { app } = build();
      const r = await request(app)
        .post('/mcp')
        .set({
          ...H,
          Authorization: `Bearer ${RO}`,
          'Content-Type': 'application/json',
        })
        .send('{"secretField":"ZZTOPVALUE",');
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe(-32700);
      expect(r.text).not.toContain('ZZTOPVALUE');
    });

    it('a deeply nested body does not crash the process and is refused', async () => {
      const { app } = build();
      const deep = '['.repeat(100000) + ']'.repeat(100000);
      const r = await request(app)
        .post('/mcp')
        .set({
          ...H,
          Authorization: `Bearer ${RO}`,
          'Content-Type': 'application/json',
        })
        .send(deep);
      expect([400, 413]).toContain(r.status);
    });

    it('a batch above the allowed size is refused', async () => {
      const { app } = build();
      const batch = Array.from({ length: 50 }, (_v, i) => ({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'ping',
      }));
      const r = await post(app, { Authorization: `Bearer ${RO}` }, batch);
      expect(r.status).toBe(400);
    });

    it('an unknown JSON-RPC method gets a JSON-RPC error, not a crash', async () => {
      const { app } = build();
      const r = await post(
        app,
        { Authorization: `Bearer ${RO}` },
        { jsonrpc: '2.0', id: 9, method: 'nope/nothing' },
      );
      expect(r.body.error.code).toBe(-32601);
    });

    it('a flood of notifications is answered and does not accumulate state', async () => {
      const { app } = build();
      for (let i = 0; i < 200; i++) {
        const r = await post(
          app,
          { Authorization: `Bearer ${RO}` },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
        );
        expect(r.status).toBe(202);
      }
    });

    it('sets nosniff and no-store on responses and does not announce the framework', async () => {
      const { app } = build();
      const r = await post(app, { Authorization: `Bearer ${RO}` });
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['cache-control']).toMatch(/no-store/);
      expect(r.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('tools over the wire', () => {
    const call = (
      app: http.RequestListener,
      token: string,
      name: string,
      args: unknown,
    ) =>
      post(
        app,
        { Authorization: `Bearer ${token}` },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name, arguments: args },
        },
      );

    it('tools/list shows only what the token class may call', async () => {
      const { app } = build();
      const ro = await post(
        app,
        { Authorization: `Bearer ${RO}` },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      );
      expect(ro.body.result.tools.map((t: { name: string }) => t.name)).toEqual(
        ['read_thing'],
      );
      const ad = await post(
        app,
        { Authorization: `Bearer ${AD}` },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      );
      expect(ad.body.result.tools.map((t: { name: string }) => t.name)).toEqual(
        ['read_thing', 'admin_thing'],
      );
      for (const t of ad.body.result.tools)
        expect(t.inputSchema.additionalProperties).toBe(false);
    });

    it('the token class and id reach the tool layer and the audit row (never the token)', async () => {
      const { app, audits } = build();
      const r = await call(app, RO, 'admin_thing', {});
      expect(JSON.parse(r.body.result.content[0].text).error.code).toBe(
        'forbidden_class',
      );
      expect(r.body.result.isError).toBe(true);
      const row = audits.at(-1)!;
      expect(row.actorName).toBe('ro');
      expect(JSON.stringify(audits)).not.toContain(RO);
    });

    it('a successful call returns the tool data as JSON text', async () => {
      const { app } = build();
      const r = await call(app, AD, 'read_thing', { a: 'hi' });
      expect(JSON.parse(r.body.result.content[0].text)).toEqual({
        echoed: 'hi',
      });
    });

    it('arguments with unknown properties are rejected by the tool layer', async () => {
      const { app, handler } = build();
      const r = await call(app, AD, 'read_thing', { a: 'x', extra: 1 });
      expect(JSON.parse(r.body.result.content[0].text).error.code).toBe(
        'invalid_input',
      );
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('official SDK client', () => {
    it('connects, lists tools and calls one over real HTTP, and a wrong token fails to connect', async () => {
      const { app, deps } = build();
      const addr = await listen(app, '127.0.0.1');
      deps.cfg.http!.allowedHosts.push(`127.0.0.1:${addr.port}`);
      const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);
      try {
        const client = new Client({ name: 'sdk-test', version: '1' });
        await client.connect(
          new StreamableHTTPClientTransport(url, {
            requestInit: { headers: { Authorization: `Bearer ${AD}` } },
          }),
        );
        const tools = await client.listTools();
        expect(tools.tools.map((t) => t.name)).toEqual([
          'read_thing',
          'admin_thing',
        ]);
        const res = await client.callTool({
          name: 'read_thing',
          arguments: { a: 'sdk' },
        });
        expect(
          JSON.parse((res.content as { text: string }[])[0]!.text),
        ).toEqual({ echoed: 'sdk' });
        await client.close();

        const bad = new Client({ name: 'sdk-bad', version: '1' });
        await expect(
          bad.connect(
            new StreamableHTTPClientTransport(url, {
              requestInit: { headers: { Authorization: 'Bearer nope' } },
            }),
          ),
        ).rejects.toThrow();
      } finally {
        addr.close();
      }
    });
  });
});

function listen(
  app: http.RequestListener,
  host = '127.0.0.1',
): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, host, () =>
      resolve({
        port: (s.address() as AddressInfo).port,
        close: () => s.close(),
      }),
    );
  });
}

function rawRequest(port: number, lines: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const net = require('net') as typeof import('net');
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    sock.on('data', (d) => (buf += d.toString()));
    sock.on('end', () =>
      resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1] ?? 0)),
    );
    sock.on('error', reject);
    sock.write(lines.join('\r\n'));
  });
}
