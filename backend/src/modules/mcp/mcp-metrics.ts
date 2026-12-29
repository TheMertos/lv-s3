/**
 * Counters of the MCP surface, rendered in Prometheus text format and appended to the existing `/metrics` output.
 * Label values come from fixed sets only: a tool name that is not registered, or an outcome outside the allow-list,
 * is folded into `other`, so a hostile client cannot create series. No token id, bucket or key is ever a label.
 */
export const OUTCOMES = [
  'ok',
  'denied',
  'invalid',
  'error',
  'rate_limited',
  'unknown',
] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const APPROVAL_EVENTS = [
  'created',
  'executed',
  'rejected',
  'expired',
] as const;
export type ApprovalEvent = (typeof APPROVAL_EVENTS)[number];

export class McpMetrics {
  private tools = new Set<string>();
  private readonly calls = new Map<string, number>();
  private readonly approvals = new Map<string, number>();
  private authFailures = 0;
  private rateLimited = 0;
  private lockouts = 0;

  /** Only registered tool names may appear as a label. */
  setKnownTools(names: Iterable<string>): void {
    this.tools = new Set(names);
  }

  call(tool: string, outcome: Outcome | string): void {
    const t = this.tools.has(tool) ? tool : 'other';
    const o = (OUTCOMES as readonly string[]).includes(outcome)
      ? outcome
      : 'unknown';
    const k = `${t}|${o}`;
    this.calls.set(k, (this.calls.get(k) ?? 0) + 1);
    if (o === 'rate_limited') this.rateLimited++;
  }

  approval(event: ApprovalEvent): void {
    if (!(APPROVAL_EVENTS as readonly string[]).includes(event)) return;
    this.approvals.set(event, (this.approvals.get(event) ?? 0) + 1);
  }

  authFailure(): void {
    this.authFailures++;
  }

  lockout(): void {
    this.lockouts++;
  }

  render(): string {
    const out: string[] = [];
    out.push('# HELP lvs3_mcp_calls_total MCP tool calls by tool and outcome.');
    out.push('# TYPE lvs3_mcp_calls_total counter');
    for (const [k, v] of [...this.calls.entries()].sort()) {
      const [tool, outcome] = k.split('|');
      out.push(
        `lvs3_mcp_calls_total{tool="${tool}",outcome="${outcome}"} ${v}`,
      );
    }
    out.push(
      '# HELP lvs3_mcp_auth_failures_total Rejected MCP authentications.',
    );
    out.push('# TYPE lvs3_mcp_auth_failures_total counter');
    out.push(`lvs3_mcp_auth_failures_total ${this.authFailures}`);
    out.push(
      '# HELP lvs3_mcp_lockouts_total MCP clients answered 429 by the failed-auth lockout.',
    );
    out.push('# TYPE lvs3_mcp_lockouts_total counter');
    out.push(`lvs3_mcp_lockouts_total ${this.lockouts}`);
    out.push(
      '# HELP lvs3_mcp_rate_limited_total MCP calls refused by the per-token rate limit.',
    );
    out.push('# TYPE lvs3_mcp_rate_limited_total counter');
    out.push(`lvs3_mcp_rate_limited_total ${this.rateLimited}`);
    out.push('# HELP lvs3_mcp_approvals_total MCP approval events.');
    out.push('# TYPE lvs3_mcp_approvals_total counter');
    for (const [e, v] of [...this.approvals.entries()].sort()) {
      out.push(`lvs3_mcp_approvals_total{event="${e}"} ${v}`);
    }
    return out.join('\n') + '\n';
  }
}

/** One instance per process, like the S3 metrics registry. */
export const mcpMetrics = new McpMetrics();
