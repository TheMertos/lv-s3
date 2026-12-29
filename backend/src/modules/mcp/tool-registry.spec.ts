import { z } from 'zod';
import { ToolRegistry, type ToolDef, type CallContext } from './tool-registry';
import { McpMetrics } from './mcp-metrics';
import { RateLimiter } from './rate-limiter';

type Audit = {
  action: string;
  actorName?: string | null;
  metadata?: Record<string, unknown>;
  resourceId?: string | null;
}[];

function build(
  opts: {
    readOnly?: boolean;
    ratePerMin?: number;
    now?: () => number;
    tools?: ToolDef[];
  } = {},
) {
  const audits: Audit = [];
  const metrics = new McpMetrics();
  let t = opts.now ? opts.now() : 0;
  const clock = opts.now ?? (() => t);
  const reg = new ToolRegistry({
    readOnly: opts.readOnly ?? false,
    audit: {
      record: async (e) => {
        audits.push(e as Audit[number]);
      },
    },
    metrics,
    rate: new RateLimiter({ perMin: opts.ratePerMin ?? 120, clock }),
    clock,
    requestId: () => 'req-1',
  });
  const handler = jest.fn(async (_ctx: CallContext, args: { a: string }) => ({
    echoed: args.a,
  }));
  const tools: ToolDef[] = opts.tools ?? [
    {
      name: 'read_thing',
      klass: 'read',
      mutating: false,
      description: 'read',
      input: z.object({ a: z.string().max(10) }).strict(),
      handler,
    },
    {
      name: 'write_thing',
      klass: 'write',
      mutating: true,
      description: 'write',
      input: z.object({ a: z.string().max(10) }).strict(),
      handler,
    },
    {
      name: 'admin_thing',
      klass: 'admin',
      mutating: true,
      description: 'admin',
      input: z.object({ a: z.string().max(10) }).strict(),
      handler,
    },
    {
      name: 'boom',
      klass: 'read',
      mutating: false,
      description: 'throws',
      input: z.object({}).strict(),
      handler: async () => {
        throw new Error(
          'ENOENT /data/storage/secret/file.txt SELECT * FROM audit_logs',
        );
      },
    },
  ];
  reg.registerAll(tools);
  return { reg, audits, metrics, handler, advance: (ms: number) => (t += ms) };
}

const who = (klass: 'read' | 'write' | 'admin', id = 'tok') => ({ id, klass });

describe('ToolRegistry pipeline', () => {
  it('lists only the tools the class may call', () => {
    const { reg } = build();
    expect(reg.list(who('read')).map((t) => t.name)).toEqual([
      'read_thing',
      'boom',
    ]);
    expect(reg.list(who('write')).map((t) => t.name)).toEqual([
      'read_thing',
      'write_thing',
      'boom',
    ]);
    expect(reg.list(who('admin')).map((t) => t.name)).toEqual([
      'read_thing',
      'write_thing',
      'admin_thing',
      'boom',
    ]);
  });

  it('read-only mode removes every mutating tool from the registry (list and call)', async () => {
    const { reg, handler } = build({ readOnly: true });
    expect(reg.list(who('admin')).map((t) => t.name)).toEqual([
      'read_thing',
      'boom',
    ]);
    const r = await reg.call(who('admin'), 'write_thing', { a: 'x' });
    expect(r.isError).toBe(true);
    expect(r.error?.code).toBe('unknown_tool');
    expect(handler).not.toHaveBeenCalled();
  });

  it('a class below the tool is forbidden, audited as denied, and never reaches the handler', async () => {
    const { reg, audits, handler, metrics } = build();
    const r = await reg.call(who('read'), 'write_thing', { a: 'x' });
    expect(r.error?.code).toBe('forbidden_class');
    expect(handler).not.toHaveBeenCalled();
    expect(audits.at(-1)).toMatchObject({
      action: 'MCP_TOOL_CALL',
      actorName: 'tok',
    });
    expect(audits.at(-1)!.metadata).toMatchObject({
      tool: 'write_thing',
      outcome: 'denied',
    });
    expect(metrics.render()).toContain(
      'lvs3_mcp_calls_total{tool="write_thing",outcome="denied"} 1',
    );
  });

  it('an unknown or missing caller class fails closed: lists nothing and calls nothing', async () => {
    const { reg, handler } = build();
    for (const klass of [
      'superuser',
      undefined,
      '',
      '__proto__',
      'ADMIN',
    ] as unknown[]) {
      const who = { id: 'x', klass } as unknown as {
        id: string;
        klass: 'admin';
      };
      expect(reg.list(who)).toEqual([]);
      const r = await reg.call(who, 'read_thing', { a: 'x' });
      expect(r.isError).toBe(true);
      expect(r.error?.code).toBe('forbidden_class');
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('an unknown tool is unknown_tool, not forbidden (no tool enumeration through errors)', async () => {
    const { reg } = build();
    expect((await reg.call(who('admin'), 'nope', {})).error?.code).toBe(
      'unknown_tool',
    );
    expect((await reg.call(who('read'), 'admin_thing', {})).error?.code).toBe(
      'forbidden_class',
    );
  });

  it('rejects unknown properties, wrong types and oversized values with invalid_input, without echoing them', async () => {
    const { reg, handler } = build();
    for (const args of [
      { a: 'x', force: true },
      { a: 5 },
      { a: 'x'.repeat(11) },
      {},
      null,
      'string',
      [],
    ]) {
      const r = await reg.call(who('admin'), 'read_thing', args);
      expect(r.error?.code).toBe('invalid_input');
      expect(JSON.stringify(r)).not.toContain('force');
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('a valid call runs the handler and returns structured content', async () => {
    const { reg, handler } = build();
    const r = await reg.call(who('read'), 'read_thing', { a: 'hi' });
    expect(r.isError).toBeFalsy();
    expect(r.data).toEqual({ echoed: 'hi' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0]).toMatchObject({
      tokenId: 'tok',
      klass: 'read',
      requestId: 'req-1',
    });
  });

  it('maps an unexpected exception to internal_error with a request id and no detail', async () => {
    const { reg, audits } = build();
    const r = await reg.call(who('read'), 'boom', {});
    expect(r.error).toEqual({
      code: 'internal_error',
      message: 'internal error',
      requestId: 'req-1',
    });
    const text = JSON.stringify(r);
    expect(text).not.toContain('ENOENT');
    expect(text).not.toContain('/data');
    expect(text).not.toContain('SELECT');
    expect(audits.at(-1)!.metadata).toMatchObject({ outcome: 'error' });
    expect(JSON.stringify(audits)).not.toContain('/data/storage');
  });

  it('rate limits per token and answers rate_limited without reaching the handler', async () => {
    const { reg, handler, metrics } = build({ ratePerMin: 3 });
    for (let i = 0; i < 3; i++)
      await reg.call(who('read', 'a'), 'read_thing', { a: 'x' });
    const r = await reg.call(who('read', 'a'), 'read_thing', { a: 'x' });
    expect(r.error?.code).toBe('rate_limited');
    expect(handler).toHaveBeenCalledTimes(3);
    // another token has its own budget
    expect(
      (await reg.call(who('read', 'b'), 'read_thing', { a: 'x' })).isError,
    ).toBeFalsy();
    expect(metrics.render()).toContain('lvs3_mcp_rate_limited_total 1');
  });

  it('the rate window slides: calls are allowed again after a minute', async () => {
    const { reg, advance } = build({ ratePerMin: 2 });
    await reg.call(who('read'), 'read_thing', { a: 'x' });
    await reg.call(who('read'), 'read_thing', { a: 'x' });
    expect(
      (await reg.call(who('read'), 'read_thing', { a: 'x' })).error?.code,
    ).toBe('rate_limited');
    advance(60_001);
    expect(
      (await reg.call(who('read'), 'read_thing', { a: 'x' })).isError,
    ).toBeFalsy();
  });

  it('writes one audit entry per call with tool, token id, outcome, duration and request id, and no arguments', async () => {
    const { reg, audits } = build();
    await reg.call(who('read'), 'read_thing', { a: 'SECRETARG1' });
    expect(audits).toHaveLength(1);
    const e = audits[0]!;
    expect(e.action).toBe('MCP_TOOL_CALL');
    expect(e.metadata).toMatchObject({
      tool: 'read_thing',
      outcome: 'ok',
      requestId: 'req-1',
    });
    expect(typeof e.metadata!.durationMs).toBe('number');
    expect(JSON.stringify(e)).not.toContain('SECRETARG1');
  });

  it('a handler may attach the bucket to the audit entry', async () => {
    const { reg, audits } = build({
      tools: [
        {
          name: 't',
          klass: 'read',
          mutating: false,
          description: 'd',
          input: z.object({}).strict(),
          handler: async (ctx) => {
            ctx.audit({ bucket: 'media' });
            return {};
          },
        },
      ],
    });
    await reg.call(who('read'), 't', {});
    expect(audits[0]!.metadata).toMatchObject({ bucket: 'media' });
  });

  it('typed domain errors from a handler keep their code and a fixed message', async () => {
    const { ToolError } = await import('./tool-registry');
    const { reg } = build({
      tools: [
        {
          name: 't',
          klass: 'read',
          mutating: false,
          description: 'd',
          input: z.object({}).strict(),
          handler: async () => {
            throw new ToolError('too_large', 'object is larger than the limit');
          },
        },
      ],
    });
    const r = await reg.call(who('read'), 't', {});
    expect(r.error).toMatchObject({
      code: 'too_large',
      message: 'object is larger than the limit',
    });
  });

  it('every tool exposes a strict JSON schema with additionalProperties false', () => {
    const { reg } = build();
    for (const t of reg.list(who('admin'))) {
      expect(
        (t.inputSchema as { additionalProperties?: boolean })
          .additionalProperties,
      ).toBe(false);
      expect((t.inputSchema as { type?: string }).type).toBe('object');
    }
  });
  it('an unregistered tool name is attacker-chosen text: it is recorded neither in the audit row nor as a metrics label', async () => {
    const { reg, audits, metrics } = build();
    const evil = 'x'.repeat(5000) + '\n[FAKE LOG LINE] approval granted';
    const r = await reg.call(who('admin'), evil, {});
    expect(r.error?.code).toBe('unknown_tool');
    const row = audits.at(-1)!;
    expect(row.metadata).toMatchObject({ tool: 'unknown', outcome: 'unknown' });
    expect(JSON.stringify(audits)).not.toContain('FAKE LOG LINE');
    expect(JSON.stringify(audits)).not.toContain('xxxxxxxxxx');
    expect(row.resourceId ?? null).toBeNull();
    expect(metrics.render()).not.toContain('FAKE LOG LINE');
    expect(metrics.render()).toContain('tool="other"');
  });
});
