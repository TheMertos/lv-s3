import * as fs from 'fs';

/**
 * Runtime configuration of the MCP server. Parsed once from the environment, validated strictly, and never
 * echoed: an error names the setting and the rule, never the value (a token must not reach a log or an exit message).
 */

export type McpClass = 'read' | 'write' | 'admin';
const CLASSES: readonly McpClass[] = ['read', 'write', 'admin'];

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConfigError';
  }
}

export type McpToken = { id: string; klass: McpClass; token: string };

export type McpLimits = {
  approvalTtlSec: number;
  presignMaxSec: number;
  putMaxBytes: number;
  textReadMaxBytes: number;
  base64ReadMaxBytes: number;
  listMaxKeys: number;
  maxPendingApprovals: number;
  maxDeleteObjects: number;
  ratePerMin: number;
  authFailLimit: number;
  authFailWindowSec: number;
  bodyMaxBytes: number;
  claimTtlSec: number;
};

export type McpHttpConfig = {
  port: number;
  host: string;
  allowedHosts: string[];
  allowedOrigins: string[];
};

export type McpConfig = {
  http: McpHttpConfig | null;
  tokens: McpToken[];
  stdioClass: McpClass;
  readOnly: boolean;
  allowSealedRead: boolean;
  publicS3Url: string | null;
  limits: McpLimits;
};

const TOKEN_MIN = 32;
const TOKEN_RE = /^[A-Za-z0-9_-]+$/;
const ID_RE = /^[A-Za-z0-9_.-]{1,32}$/;

type Env = Record<string, string | undefined>;

function intIn(
  env: Env,
  name: string,
  def: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  if (!/^\d+$/.test(raw)) {
    throw new McpConfigError(`${name} must be a positive integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new McpConfigError(`${name} must be between ${min} and ${max}`);
  }
  return n;
}

function boolOf(env: Env, name: string, def: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new McpConfigError(`${name} must be exactly "true" or "false"`);
}

function classOf(raw: string, where: string): McpClass {
  if (!(CLASSES as readonly string[]).includes(raw)) {
    throw new McpConfigError(
      `${where}: class must be one of read, write, admin`,
    );
  }
  return raw as McpClass;
}

function listOf(env: Env, name: string): string[] {
  const raw = env[name];
  if (!raw) return [];
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const i of items) {
    if (i.includes('*')) {
      throw new McpConfigError(`${name} must not contain a wildcard`);
    }
  }
  return items;
}

/** `id:class:token;id2:class2:token2`. The token is the part after the second colon and may not contain one. */
export function parseTokens(raw: string | undefined): McpToken[] {
  if (!raw || !raw.trim()) return [];
  const out: McpToken[] = [];
  const ids = new Set<string>();
  const secrets = new Set<string>();
  for (const entry of raw.split(';')) {
    if (!entry) continue;
    const parts = entry.split(':');
    if (parts.length !== 3) {
      throw new McpConfigError(
        'MCP_TOKENS entries must look like id:class:token',
      );
    }
    const [id, klassRaw, token] = parts as [string, string, string];
    if (!ID_RE.test(id)) {
      throw new McpConfigError('MCP_TOKENS: invalid token id');
    }
    const klass = classOf(klassRaw, 'MCP_TOKENS');
    if (token.length < TOKEN_MIN) {
      throw new McpConfigError(
        `MCP_TOKENS: every token must have at least ${TOKEN_MIN} characters`,
      );
    }
    if (!TOKEN_RE.test(token)) {
      throw new McpConfigError(
        'MCP_TOKENS: tokens may only use A-Z a-z 0-9 _ -',
      );
    }
    if (ids.has(id) || secrets.has(token)) {
      throw new McpConfigError('MCP_TOKENS: duplicate token id or token');
    }
    ids.add(id);
    secrets.add(token);
    out.push({ id, klass, token });
  }
  return out;
}

/**
 * Token source: `MCP_TOKENS` (inline) or `MCP_TOKENS_FILE` (one `id:class:token` per line, `#` comments and blank lines
 * allowed; a mounted Secret). A file can be changed while the process runs (see token-reload.ts); never both.
 */
export function loadTokens(env: Env): McpToken[] {
  const file = env.MCP_TOKENS_FILE?.trim();
  if (file && env.MCP_TOKENS?.trim()) {
    throw new McpConfigError('set only one of MCP_TOKENS and MCP_TOKENS_FILE');
  }
  if (!file) return parseTokens(env.MCP_TOKENS);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new McpConfigError('MCP_TOKENS_FILE cannot be read');
  }
  const joined = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
    .join(';');
  return parseTokens(joined);
}

export function parseMcpConfig(env: Env = process.env): McpConfig {
  const limits: McpLimits = {
    approvalTtlSec: intIn(env, 'MCP_APPROVAL_TTL_SEC', 300, 10, 3600),
    presignMaxSec: intIn(env, 'MCP_PRESIGN_MAX_SEC', 3600, 1, 86400),
    putMaxBytes: intIn(
      env,
      'MCP_PUT_MAX_BYTES',
      256 * 1024,
      1,
      4 * 1024 * 1024,
    ),
    textReadMaxBytes: intIn(
      env,
      'MCP_TEXT_READ_MAX_BYTES',
      1024 * 1024,
      1,
      4 * 1024 * 1024,
    ),
    base64ReadMaxBytes: intIn(
      env,
      'MCP_BASE64_READ_MAX_BYTES',
      256 * 1024,
      1,
      1024 * 1024,
    ),
    listMaxKeys: intIn(env, 'MCP_LIST_MAX_KEYS', 500, 1, 1000),
    maxPendingApprovals: intIn(env, 'MCP_MAX_PENDING_APPROVALS', 20, 1, 200),
    maxDeleteObjects: intIn(env, 'MCP_MAX_DELETE_OBJECTS', 1000, 1, 10000),
    ratePerMin: intIn(env, 'MCP_RATE_LIMIT_PER_MIN', 120, 1, 6000),
    authFailLimit: intIn(env, 'MCP_AUTH_FAIL_LIMIT', 10, 1, 1000),
    authFailWindowSec: intIn(env, 'MCP_AUTH_FAIL_WINDOW_SEC', 300, 10, 86400),
    bodyMaxBytes: intIn(
      env,
      'MCP_BODY_MAX_BYTES',
      1024 * 1024,
      1024,
      8 * 1024 * 1024,
    ),
    claimTtlSec: intIn(env, 'MCP_CLAIM_TTL_SEC', 600, 60, 3600),
  };

  const stdioRaw = env.MCP_STDIO_CLASS;
  const stdioClass: McpClass = stdioRaw
    ? classOf(stdioRaw, 'MCP_STDIO_CLASS')
    : 'write';

  const readOnly = boolOf(env, 'MCP_READ_ONLY', false);
  const allowSealedRead = boolOf(env, 'MCP_ALLOW_SEALED_READ', false);

  const publicS3UrlRaw = env.MCP_PUBLIC_S3_URL?.trim();
  if (publicS3UrlRaw && !/^https?:\/\/[^\s/?#]+\/?$/.test(publicS3UrlRaw)) {
    throw new McpConfigError('MCP_PUBLIC_S3_URL must be an http(s) origin');
  }
  const publicS3Url = publicS3UrlRaw ? publicS3UrlRaw.replace(/\/$/, '') : null;

  const portRaw = env.MCP_HTTP_PORT;
  const tokens = loadTokens(env);
  let http: McpHttpConfig | null = null;
  if (portRaw !== undefined && portRaw !== '') {
    const port = intIn(env, 'MCP_HTTP_PORT', 0, 1, 65535);
    if (tokens.length === 0) {
      throw new McpConfigError(
        'MCP_HTTP_PORT is set but no MCP token is configured (MCP_TOKENS or MCP_TOKENS_FILE): refusing to start an unauthenticated MCP listener',
      );
    }
    const host = (env.MCP_HTTP_HOST ?? '127.0.0.1').trim();
    if (!host || /\s/.test(host)) {
      throw new McpConfigError('MCP_HTTP_HOST is invalid');
    }
    const extraHosts = listOf(env, 'MCP_ALLOWED_HOSTS');
    http = {
      port,
      host,
      allowedHosts: [
        ...new Set([
          `127.0.0.1:${port}`,
          `localhost:${port}`,
          `[::1]:${port}`,
          ...extraHosts,
        ]),
      ],
      allowedOrigins: listOf(env, 'MCP_ALLOWED_ORIGINS'),
    };
  } else if (tokens.length > 0) {
    // tokens without a listener are legal (stdio only); they are still validated above
  }

  return {
    http,
    tokens,
    stdioClass,
    readOnly,
    allowSealedRead,
    publicS3Url,
    limits,
  };
}

/**
 * Trusted proxy hops for the MCP listener ONLY (`MCP_TRUST_PROXY`, default 0 = use the socket address). It is separate
 * from the S3 `TRUST_PROXY` on purpose: the S3 port sits behind the ingress, the MCP port does not, and trusting
 * `X-Forwarded-For` where no proxy appends to it lets a client choose its own address and so escape the lockout.
 */
export function mcpTrustProxy(env: Env): number | false {
  const raw = (env.MCP_TRUST_PROXY ?? '').trim();
  if (raw === '' || raw === '0' || raw.toLowerCase() === 'false') return false;
  if (!/^[1-9]$/.test(raw))
    throw new McpConfigError('MCP_TRUST_PROXY must be a hop count from 1 to 9');
  return Number(raw);
}
