import { z } from 'zod';
import type { McpClass } from './mcp-config';
import type { McpMetrics, Outcome } from './mcp-metrics';
import type { RateLimiter } from './rate-limiter';

export type ToolErrorCode =
  | 'unknown_tool'
  | 'forbidden_class'
  | 'invalid_input'
  | 'rate_limited'
  | 'internal_error'
  | 'too_large'
  | 'not_found'
  | 'exists'
  | 'sealed_read_disabled'
  | 'too_many_objects'
  | 'state_changed'
  | 'approval_invalid'
  | 'approval_expired'
  | 'approval_mismatch'
  | 'too_many_pending'
  | 'not_supported'
  | 'conflict';

/** A failure the handler wants the client to see. The message must be fixed text, never derived from input or internals. */
export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

export type CallContext = {
  tokenId: string;
  klass: McpClass;
  requestId: string;
  /** Adds fields (for example the bucket) to this call's audit entry. Never pass content or secrets. */
  audit: (extra: {
    bucket?: string;
    resourceId?: string;
    [k: string]: unknown;
  }) => void;
};

export type ToolDef<I = any> = {
  name: string;
  klass: McpClass;
  /** Changes state: not registered at all when MCP_READ_ONLY=true. */
  mutating: boolean;
  description: string;
  input: z.ZodType<I>;
  handler: (ctx: CallContext, args: I) => Promise<unknown>;
};

export type ToolResult = {
  isError?: boolean;
  data?: unknown;
  error?: { code: ToolErrorCode; message: string; requestId?: string };
};

export type ToolListing = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mutating: boolean;
  klass: McpClass;
};

const RANK: Record<McpClass, number> = { read: 0, write: 1, admin: 2 };

type AuditSink = {
  record: (e: {
    action: string;
    actorType?: string;
    actorName?: string | null;
    resourceType?: string | null;
    resourceId?: string | null;
    metadata?: Record<string, unknown>;
  }) => Promise<void>;
};

export type RegistryDeps = {
  readOnly: boolean;
  audit: AuditSink;
  metrics: McpMetrics;
  rate: RateLimiter;
  clock?: () => number;
  requestId?: () => string;
};

/**
 * The single pipeline every tool passes through, so a check cannot be forgotten in one tool:
 * registry (read-only removes mutating tools) -> class -> rate limit -> strict schema -> handler -> error mapping ->
 * audit and metrics. The client never sees an exception message, a path or SQL; only a stable code, a fixed message
 * and a request id.
 */
/** Fail closed: a caller class that is not one of the three known ones may call nothing. */
function allows(caller: unknown, needed: McpClass): boolean {
  if (
    typeof caller !== 'string' ||
    !Object.prototype.hasOwnProperty.call(RANK, caller)
  )
    return false;
  return RANK[caller as McpClass] >= RANK[needed];
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDef>();
  private readonly schemas = new Map<string, Record<string, unknown>>();

  constructor(private readonly deps: RegistryDeps) {}

  registerAll(defs: ToolDef[]): void {
    for (const d of defs) {
      if (this.deps.readOnly && d.mutating) continue;
      if (this.tools.has(d.name)) throw new Error(`duplicate tool ${d.name}`);
      this.tools.set(d.name, d);
      this.schemas.set(d.name, toStrictJsonSchema(d.input));
    }
    this.deps.metrics.setKnownTools(this.tools.keys());
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  list(who: { klass: McpClass }): ToolListing[] {
    return [...this.tools.values()]
      .filter((t) => allows(who.klass, t.klass))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: this.schemas.get(t.name)!,
        mutating: t.mutating,
        klass: t.klass,
      }));
  }

  async call(
    who: { id: string; klass: McpClass },
    name: string,
    args: unknown,
  ): Promise<ToolResult> {
    const now = this.deps.clock ?? Date.now;
    const started = now();
    const requestId = (this.deps.requestId ?? defaultRequestId)();
    const extra: Record<string, unknown> = {};
    const finish = async (
      outcome: Outcome,
      res: ToolResult,
    ): Promise<ToolResult> => {
      this.deps.metrics.call(name, outcome);
      await this.deps.audit.record({
        action: 'MCP_TOOL_CALL',
        actorType: 'mcp',
        actorName: who.id,
        resourceType: 'mcp_tool',
        resourceId: this.tools.has(name) ? name : null,
        metadata: {
          // an unregistered name is attacker-chosen text: it is not recorded
          tool: this.tools.has(name) ? name : 'unknown',
          outcome,
          durationMs: Math.max(0, now() - started),
          requestId,
          ...extra,
        },
      });
      return res;
    };
    const fail = (
      code: ToolErrorCode,
      message: string,
      withId = false,
    ): ToolResult => ({
      isError: true,
      error: { code, message, ...(withId ? { requestId } : {}) },
    });

    const tool = this.tools.get(name);
    if (!tool) return finish('unknown', fail('unknown_tool', 'unknown tool'));
    if (!allows(who.klass, tool.klass)) {
      return finish(
        'denied',
        fail('forbidden_class', 'this token class may not call this tool'),
      );
    }
    if (!this.deps.rate.allow(who.id)) {
      return finish(
        'rate_limited',
        fail('rate_limited', 'too many calls, slow down'),
      );
    }
    const parsed = tool.input.safeParse(args ?? undefined);
    if (!parsed.success) {
      // Field names are fixed by the schema, but the issue text can quote input: report only the paths.
      const paths = [
        ...new Set(
          parsed.error.issues.map(
            (i) => i.path.map(String).join('.') || '(root)',
          ),
        ),
      ];
      return finish(
        'invalid',
        fail('invalid_input', `invalid input: ${paths.slice(0, 5).join(', ')}`),
      );
    }
    const ctx: CallContext = {
      tokenId: who.id,
      klass: who.klass,
      requestId,
      audit: (e) => Object.assign(extra, e),
    };
    try {
      const data = await tool.handler(ctx, parsed.data);
      return finish('ok', { data });
    } catch (e) {
      if (e instanceof ToolError) {
        return finish('error', fail(e.code, e.message, true));
      }
      // The detail stays out of the result and out of the audit row; the request id ties them to the server log.
      process.stderr.write(
        `mcp internal error request=${requestId} tool=${name} ${e instanceof Error ? e.name : 'error'}\n`,
      );
      return finish('error', fail('internal_error', 'internal error', true));
    }
  }
}

let counter = 0;
function defaultRequestId(): string {
  counter = (counter + 1) % 0xffffff;
  return `${Date.now().toString(36)}-${counter.toString(36)}`;
}

/** zod -> JSON Schema, with `additionalProperties: false` forced on every object so clients see the strict contract. */
export function toStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n && typeof n === 'object') {
      const o = n as Record<string, unknown>;
      if (o.type === 'object' || o.properties) o.additionalProperties = false;
      Object.values(o).forEach(walk);
    }
  };
  walk(json);
  delete json.$schema;
  return json;
}
