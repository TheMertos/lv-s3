import * as http from 'http';
import * as express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpConfig } from './mcp-config';
import type { TokenAuthenticator } from './token-auth';
import type { ToolRegistry } from './tool-registry';
import type { AuthLockout } from './auth-lockout';
import type { McpMetrics } from './mcp-metrics';
import { checkHostOrigin } from './host-origin';
import { buildMcpServer } from './mcp-server';

export type McpHttpDeps = {
  cfg: McpConfig;
  auth: TokenAuthenticator;
  registry: ToolRegistry;
  lockout: AuthLockout;
  metrics: McpMetrics;
  audit: {
    record: (e: {
      action: string;
      actorType?: string;
      actorName?: string | null;
      resourceType?: string | null;
      resourceId?: string | null;
      metadata?: Record<string, unknown>;
      ip?: string | null;
    }) => Promise<void>;
  };
  /** Express `trust proxy` value: number of trusted hops, or false (use the socket address). */
  trustProxy: number | false | string;
  version: string;
};

const MAX_BATCH = 20;

/** Every refusal before the tool layer has a fixed body, so a client learns nothing from the wording. */
const BODY_UNAUTHORIZED = JSON.stringify({ error: 'unauthorized' });
const BODY_FORBIDDEN = JSON.stringify({ error: 'forbidden' });
const BODY_LOCKED = JSON.stringify({ error: 'too_many_attempts' });

function send(
  res: Response,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  res
    .status(status)
    .set({ 'Content-Type': 'application/json', ...headers })
    .send(body);
}

function rpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  send(
    res,
    status,
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }),
  );
}

function countRaw(req: Request, name: string): number {
  let n = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]!.toLowerCase() === name) n++;
  }
  return n;
}

function isMessage(m: unknown): boolean {
  return (
    typeof m === 'object' &&
    m !== null &&
    !Array.isArray(m) &&
    (m as { jsonrpc?: unknown }).jsonrpc === '2.0'
  );
}

/**
 * The Streamable HTTP transport as an Express app on its OWN listener (never mounted on the S3 or admin app).
 * Order of the pipeline, cheapest and least informative first:
 *   Host/Origin (DNS rebinding) -> lockout (429, token not compared) -> Bearer token (constant time, one 401 body)
 *   -> method/path -> JSON body (size limit) -> JSON-RPC shape -> SDK transport (stateless: one server per request).
 */
export function createMcpHttpApp(deps: McpHttpDeps): express.Express {
  const { cfg } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('strict routing', true);
  if (deps.trustProxy !== false) app.set('trust proxy', deps.trustProxy);

  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });

  // 1. Host and Origin
  app.use((req, res, next) => {
    if (
      countRaw(req, 'host') !== 1 ||
      !checkHostOrigin(
        req.headers,
        cfg.http ?? { allowedHosts: [], allowedOrigins: [] },
      )
    ) {
      return send(res, 403, BODY_FORBIDDEN);
    }
    next();
  });

  // 2. lockout, then 3. token
  app.use((req, res, next) => {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    if (deps.lockout.isLocked(ip)) {
      deps.metrics.lockout();
      return send(res, 429, BODY_LOCKED, {
        'Retry-After': String(cfg.limits.authFailWindowSec),
      });
    }
    const dup = countRaw(req, 'authorization') > 1;
    const result = dup
      ? ({ ok: false } as const)
      : deps.auth.check(req.headers.authorization);
    if (!result.ok) {
      deps.metrics.authFailure();
      if (deps.lockout.recordFailure(ip).justLocked) {
        void deps.audit.record({
          action: 'MCP_AUTH_LOCKOUT',
          actorType: 'mcp',
          resourceType: 'mcp_http',
          ip,
          metadata: {
            limit: cfg.limits.authFailLimit,
            windowSec: cfg.limits.authFailWindowSec,
          },
        });
      }
      return send(res, 401, BODY_UNAUTHORIZED, {
        'WWW-Authenticate': 'Bearer realm="lv-s3-mcp"',
      });
    }
    res.locals.who = { id: result.id, klass: result.klass };
    next();
  });

  // 4. method and path (only after authentication, so an anonymous caller learns nothing about the surface)
  app.all('/mcp', (req, res, next) => {
    if (req.method !== 'POST')
      return send(res, 405, JSON.stringify({ error: 'method_not_allowed' }), {
        Allow: 'POST',
      });
    if (!req.is('application/json'))
      return send(
        res,
        415,
        JSON.stringify({ error: 'unsupported_media_type' }),
      );
    next();
  });

  // 5. body
  app.post(
    '/mcp',
    express.json({
      limit: cfg.limits.bodyMaxBytes,
      type: 'application/json',
      strict: true,
    }),
  );

  // 6. protocol
  app.post('/mcp', async (req: Request, res: Response) => {
    const body: unknown = req.body;
    const batch = Array.isArray(body);
    if (batch && (body as unknown[]).length > MAX_BATCH)
      return rpcError(res, 400, -32600, 'batch too large');
    if (
      batch
        ? !(body as unknown[]).every(isMessage) ||
          (body as unknown[]).length === 0
        : !isMessage(body)
    ) {
      return rpcError(res, 400, -32600, 'invalid request');
    }
    const who = res.locals.who as {
      id: string;
      klass: 'read' | 'write' | 'admin';
    };
    const server = buildMcpServer(deps.registry, who, deps.version);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) rpcError(res, 500, -32603, 'internal error');
    }
  });

  app.use((_req, res) =>
    send(res, 404, JSON.stringify({ error: 'not_found' })),
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.too.large')
      return send(res, 413, JSON.stringify({ error: 'payload_too_large' }));
    if (e?.type === 'entity.parse.failed' || e instanceof SyntaxError)
      return rpcError(res, 400, -32700, 'parse error');
    if (res.headersSent) return;
    return rpcError(res, 500, -32603, 'internal error');
  });

  return app;
}

/** Starts the listener with connection limits and timeouts so slow or numerous clients cannot hold it hostage. */
export function startMcpHttp(
  deps: McpHttpDeps,
  onCreate?: (server: http.Server) => void,
): Promise<http.Server> {
  const http_ = deps.cfg.http!;
  const server = http.createServer(createMcpHttpApp(deps));
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  server.maxConnections = 512;
  onCreate?.(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(http_.port, http_.host, () => resolve(server));
  });
}
