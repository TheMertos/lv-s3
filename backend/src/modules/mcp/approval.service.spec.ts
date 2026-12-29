import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { McpApprovalEntity } from '../../entities/mcp-approval.entity';
import { McpSecretClaimEntity } from '../../entities/mcp-secret-claim.entity';
import { AuditLogEntity } from '../../entities/audit-log.entity';
import { McpApprovals1730900000000 } from '../../migrations/1730900000000-McpApprovals';
import { AuditLogSchema1730400000000 } from '../../migrations/1730400000000-AuditLogSchema';
import { AuditService } from '../audit/audit.service';
import { ApprovalService, ApprovalError } from './approval.service';
import { payloadHash } from './payload-hash';

describe('ApprovalService (real SQLite)', () => {
  let dir: string;
  let ds: DataSource;
  let audit: AuditService;
  let now: number;
  let svc: ApprovalService;
  const summary = { objects: 3, bytes: 12 };
  const payload = (over: Record<string, unknown> = {}) => ({
    tool: 'object_delete',
    bucket: 'b',
    prefix: 'logs/',
    action: 'delete',
    ...over,
  });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-s3-appr-'));
    ds = await new DataSource({
      type: 'sqlite',
      database: path.join(dir, 'a.db'),
      entities: [McpApprovalEntity, McpSecretClaimEntity, AuditLogEntity],
      migrations: [AuditLogSchema1730400000000, McpApprovals1730900000000],
      migrationsTableName: 'typeorm_migrations',
    }).initialize();
    await ds.runMigrations();
    audit = new AuditService(ds.getRepository(AuditLogEntity));
    now = 1_000_000;
    svc = new ApprovalService(ds.getRepository(McpApprovalEntity), audit, {
      ttlSec: 300,
      maxPending: 3,
      clock: () => now,
    });
  });
  afterEach(async () => {
    await ds.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const auditActions = async () =>
    (await ds.getRepository(AuditLogEntity).find({ order: { id: 'ASC' } })).map(
      (r) => r.action,
    );

  it('creates an approval and returns an unguessable id, expiry and the summary; the database never holds the id', async () => {
    const a = await svc.create('tok1', payload(), summary);
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
    expect(a.expiresAt).toBe(now + 300_000);
    expect(a.summary).toEqual(summary);
    const rows = await ds.query('SELECT * FROM mcp_approvals');
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(a.id);
  });

  it('two approvals never share an id', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++)
      ids.add(
        (await svc.create('t', payload({ prefix: `p${i}/` }), summary)).id,
      );
    expect(ids.size).toBe(3);
  });

  it('consume succeeds once with the same token and payload, and deletes the row', async () => {
    const a = await svc.create('tok1', payload(), summary);
    const got = await svc.consume('tok1', a.id, payload());
    expect(got.summary).toEqual(summary);
    expect(await ds.query('SELECT * FROM mcp_approvals')).toHaveLength(0);
  });

  it('a second consume of the same id fails with approval_invalid (replay)', async () => {
    const a = await svc.create('tok1', payload(), summary);
    await svc.consume('tok1', a.id, payload());
    await expect(svc.consume('tok1', a.id, payload())).rejects.toMatchObject({
      code: 'approval_invalid',
    });
  });

  it('a different token cannot redeem it and does NOT burn it', async () => {
    const a = await svc.create('tok1', payload(), summary);
    await expect(svc.consume('tok2', a.id, payload())).rejects.toMatchObject({
      code: 'approval_invalid',
    });
    await expect(svc.consume('tok1', a.id, payload())).resolves.toBeDefined();
  });

  it('a changed payload is approval_mismatch and the approval is consumed', async () => {
    const a = await svc.create('tok1', payload(), summary);
    await expect(
      svc.consume('tok1', a.id, payload({ prefix: 'other/' })),
    ).rejects.toMatchObject({ code: 'approval_mismatch' });
    await expect(svc.consume('tok1', a.id, payload())).rejects.toMatchObject({
      code: 'approval_invalid',
    });
  });

  it.each([
    ['tool', { tool: 'bucket_delete' }],
    ['bucket', { bucket: 'c' }],
    ['action', { action: 'purge' }],
    ['an extra field', { visibility: 'public' }],
  ])('a change of %s invalidates the approval', async (_n, over) => {
    const a = await svc.create('tok1', payload(), summary);
    await expect(
      svc.consume('tok1', a.id, payload(over)),
    ).rejects.toMatchObject({
      code: 'approval_mismatch',
    });
  });

  it('expires after the TTL: approval_expired, the row is removed', async () => {
    const a = await svc.create('tok1', payload(), summary);
    now += 300_001;
    await expect(svc.consume('tok1', a.id, payload())).rejects.toMatchObject({
      code: 'approval_expired',
    });
    expect(await ds.query('SELECT * FROM mcp_approvals')).toHaveLength(0);
  });

  it('is still valid at the last millisecond of the TTL', async () => {
    const a = await svc.create('tok1', payload(), summary);
    now += 300_000;
    await expect(svc.consume('tok1', a.id, payload())).resolves.toBeDefined();
  });

  it('an unknown id is approval_invalid', async () => {
    await expect(
      svc.consume('tok1', 'a'.repeat(43), payload()),
    ).rejects.toMatchObject({ code: 'approval_invalid' });
  });

  it('a malformed id is approval_invalid and the database is not even queried (no hash, no read)', async () => {
    const repo = ds.getRepository(McpApprovalEntity);
    const reads = jest.spyOn(repo, 'findOne');
    const writes = jest.spyOn(repo, 'createQueryBuilder');
    const s = new ApprovalService(repo, audit, {
      ttlSec: 300,
      maxPending: 3,
      clock: () => now,
    });
    for (const bad of [
      '',
      'x',
      '../../etc',
      'a'.repeat(42),
      'a'.repeat(44),
      'a'.repeat(5000),
      'a'.repeat(42) + '=',
    ]) {
      await expect(s.consume('tok1', bad, payload())).rejects.toMatchObject({
        code: 'approval_invalid',
      });
    }
    await expect(
      s.consume('tok1', undefined as unknown as string, payload()),
    ).rejects.toMatchObject({ code: 'approval_invalid' });
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    reads.mockRestore();
    writes.mockRestore();
  });

  it('caps pending approvals per token and counts only the unexpired ones', async () => {
    for (let i = 0; i < 3; i++)
      await svc.create('tok1', payload({ prefix: `p${i}/` }), summary);
    await expect(
      svc.create('tok1', payload({ prefix: 'p9/' }), summary),
    ).rejects.toMatchObject({
      code: 'too_many_pending',
    });
    // another token is not affected
    await expect(svc.create('tok2', payload(), summary)).resolves.toBeDefined();
    // after expiry the slots are free again
    now += 300_001;
    await expect(
      svc.create('tok1', payload({ prefix: 'p9/' }), summary),
    ).resolves.toBeDefined();
  });

  it('purges expired rows whenever a new approval is created', async () => {
    await svc.create('tok1', payload(), summary);
    now += 400_000;
    await svc.create('tok2', payload(), summary);
    expect(await ds.query('SELECT token_id FROM mcp_approvals')).toEqual([
      { token_id: 'tok2' },
    ]);
  });

  it('exactly one of 25 concurrent consumes wins (single-use race)', async () => {
    const a = await svc.create('tok1', payload(), summary);
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => svc.consume('tok1', a.id, payload())),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(1);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as ApprovalError).code).toBe('approval_invalid');
      }
    }
  });

  it('writes an audit entry for create, execute, reject and expire, with only the 8-char id prefix', async () => {
    const a = await svc.create('tok1', payload(), summary);
    await svc.consume('tok1', a.id, payload());
    const b = await svc.create('tok1', payload(), summary);
    await svc.consume('tok1', b.id, payload({ prefix: 'x/' })).catch(() => {});
    const c = await svc.create('tok1', payload(), summary);
    now += 301_000;
    await svc.consume('tok1', c.id, payload()).catch(() => {});
    expect(await auditActions()).toEqual([
      'MCP_APPROVAL_CREATED',
      'MCP_APPROVAL_EXECUTED',
      'MCP_APPROVAL_CREATED',
      'MCP_APPROVAL_REJECTED',
      'MCP_APPROVAL_CREATED',
      'MCP_APPROVAL_EXPIRED',
    ]);
    const all = JSON.stringify(await ds.getRepository(AuditLogEntity).find());
    expect(all).not.toContain(a.id);
    expect(all).not.toContain(b.id);
    expect(all).toContain(a.id.slice(0, 8));
  });

  it('the payload hash is canonical: key order does not matter, values do', () => {
    expect(payloadHash({ a: 1, b: 2 })).toBe(payloadHash({ b: 2, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: '1' }));
    expect(payloadHash({ a: undefined, b: 1 })).toBe(payloadHash({ b: 1 }));
  });

  it('create cannot also execute: it returns no executable side effect', async () => {
    const before = await ds.query('SELECT count(*) AS n FROM mcp_approvals');
    await svc.create('tok1', payload(), summary);
    const after = await ds.query('SELECT count(*) AS n FROM mcp_approvals');
    expect(after[0].n).toBe(before[0].n + 1);
  });
});
