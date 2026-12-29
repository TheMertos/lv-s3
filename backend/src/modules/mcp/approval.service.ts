import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { Repository } from 'typeorm';
import { McpApprovalEntity } from '../../entities/mcp-approval.entity';
import { AuditService } from '../audit/audit.service';
import { payloadHash } from './payload-hash';

export type ApprovalErrorCode =
  | 'approval_invalid'
  | 'approval_expired'
  | 'approval_mismatch'
  | 'too_many_pending';

export class ApprovalError extends Error {
  constructor(readonly code: ApprovalErrorCode) {
    super(code);
    this.name = 'ApprovalError';
  }
}

export type ApprovalOptions = {
  ttlSec: number;
  maxPending: number;
  /** Epoch milliseconds; replaced in tests. */
  clock?: () => number;
};

export type CreatedApproval = {
  id: string;
  expiresAt: number;
  summary: unknown;
};

const ID_RE = /^[A-Za-z0-9_-]{43}$/;

function idHash(id: string): string {
  return createHash('sha256').update(id, 'utf8').digest('hex');
}

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/**
 * Two-step approvals of destructive and exposure-changing MCP actions.
 *
 * - The id is 32 random bytes (base64url) handed to the caller once; only its SHA-256 is stored.
 * - An approval is bound to the token that asked for it and to the SHA-256 of the canonical payload.
 * - Consumption is a single `DELETE ... WHERE id_hash = ? AND token_id = ?` whose affected-row count decides:
 *   with N concurrent callers exactly one sees 1. No transaction is needed, so it also works on the shared,
 *   serialised SQLite connection of this process.
 * - A wrong token deletes nothing (it must not let a stranger burn someone else's approval); a wrong payload
 *   DOES consume it, so a client cannot probe payloads against one approval.
 */
export class ApprovalService {
  private readonly clock: () => number;

  constructor(
    private readonly repo: Repository<McpApprovalEntity>,
    private readonly audit: AuditService,
    private readonly opts: ApprovalOptions,
  ) {
    this.clock = opts.clock ?? (() => Date.now());
  }

  async create(
    tokenId: string,
    payload: Record<string, unknown>,
    summary: unknown,
  ): Promise<CreatedApproval> {
    const now = this.clock();
    await this.repo
      .createQueryBuilder()
      .delete()
      .where('expires_at < :now', { now })
      .execute();

    const pending = await this.repo
      .createQueryBuilder('a')
      .where('a.token_id = :tokenId AND a.expires_at >= :now', { tokenId, now })
      .getCount();
    if (pending >= this.opts.maxPending) {
      throw new ApprovalError('too_many_pending');
    }

    const id = randomBytes(32).toString('base64url');
    const expiresAt = now + this.opts.ttlSec * 1000;
    await this.repo.insert({
      idHash: idHash(id),
      tokenId,
      tool: String(payload.tool ?? ''),
      payloadHash: payloadHash(payload),
      summaryJson: JSON.stringify(summary ?? null),
      createdAt: now,
      expiresAt,
    });
    await this.audit.record({
      action: 'MCP_APPROVAL_CREATED',
      actorType: 'mcp',
      actorName: tokenId,
      resourceType: 'mcp_approval',
      resourceId: id.slice(0, 8),
      metadata: { tool: payload.tool, expiresAt },
    });
    return { id, expiresAt, summary };
  }

  /**
   * Redeems an approval for exactly this token and payload.
   * @returns the summary that was shown to the human at step one
   */
  async consume(
    tokenId: string,
    id: string,
    payload: Record<string, unknown>,
  ): Promise<{ summary: unknown }> {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      throw new ApprovalError('approval_invalid');
    }
    const now = this.clock();
    const hash = idHash(id);
    const row = await this.repo.findOne({ where: { idHash: hash } });
    // constant-time check that the row found is the one asked for (defence in depth against a driver quirk)
    if (!row || !sameHex(row.idHash, hash) || row.tokenId !== tokenId) {
      throw new ApprovalError('approval_invalid');
    }
    // One statement decides the single winner.
    const del = await this.repo
      .createQueryBuilder()
      .delete()
      .where('id_hash = :hash AND token_id = :tokenId', { hash, tokenId })
      .execute();
    if (!del.affected) throw new ApprovalError('approval_invalid');

    const short = id.slice(0, 8);
    if (row.expiresAt < now) {
      await this.record('MCP_APPROVAL_EXPIRED', tokenId, short, row.tool);
      throw new ApprovalError('approval_expired');
    }
    if (!sameHex(row.payloadHash, payloadHash(payload))) {
      await this.record('MCP_APPROVAL_REJECTED', tokenId, short, row.tool, {
        reason: 'payload_mismatch',
      });
      throw new ApprovalError('approval_mismatch');
    }
    await this.record('MCP_APPROVAL_EXECUTED', tokenId, short, row.tool);
    return { summary: JSON.parse(row.summaryJson) as unknown };
  }

  private record(
    action: string,
    tokenId: string,
    short: string,
    tool: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    return this.audit.record({
      action,
      actorType: 'mcp',
      actorName: tokenId,
      resourceType: 'mcp_approval',
      resourceId: short,
      metadata: { tool, ...extra },
    });
  }
}
