import { Test } from '@nestjs/testing';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { AdminAppModule } from '../../admin-app.module';
import { StorageService } from '../storage/storage.service';
import { BucketsService } from '../buckets/buckets.service';
import { ServiceAccountsService } from '../service-accounts/service-accounts.service';
import { IamPolicyService } from '../iam/iam-policy.service';
import { AuditService } from '../audit/audit.service';
import { HealthService } from '../health/health.service';
import { ApprovalService } from './approval.service';
import { McpApprovalEntity } from '../../entities/mcp-approval.entity';
import { McpSecretClaimEntity } from '../../entities/mcp-secret-claim.entity';
import { AuditLogEntity } from '../../entities/audit-log.entity';
import { ServiceAccountEntity } from '../../entities/service-account.entity';
import { parseMcpConfig, type McpConfig } from './mcp-config';
import { buildAllTools, type ToolDeps } from './tools';
import { ToolRegistry } from './tool-registry';
import { McpMetrics } from './mcp-metrics';
import { RateLimiter } from './rate-limiter';
import type { INestApplication } from '@nestjs/common';

export type Fixture = {
  app: INestApplication;
  ds: DataSource;
  storage: StorageService;
  buckets: BucketsService;
  accounts: ServiceAccountsService;
  iam: IamPolicyService;
  audit: AuditService;
  approvals: ApprovalService;
  cfg: McpConfig;
  deps: ToolDeps;
  registry: ToolRegistry;
  metrics: McpMetrics;
  root: string;
  advance: (ms: number) => void;
  /** Calls a tool as token `id` of class `klass`; returns the raw ToolResult. */
  call: (
    klass: 'read' | 'write' | 'admin',
    tool: string,
    args: unknown,
    id?: string,
  ) => Promise<import('./tool-registry').ToolResult>;
  auditRows: () => Promise<AuditLogEntity[]>;
  close: () => Promise<void>;
};

let seq = 0;

/** Boots the real admin module graph on a scratch DB and storage root and builds the real tool set on top of it. */
export async function startFixture(
  env: Record<string, string> = {},
  opts: { readOnly?: boolean } = {},
): Promise<Fixture> {
  const tag = `mcp${process.pid}-${++seq}`;
  const root = path.join(os.tmpdir(), `lv-s3-${tag}-storage`);
  const db = path.join(os.tmpdir(), `lv-s3-${tag}.sqlite`);
  Object.assign(process.env, {
    DATABASE_PATH: db,
    STORAGE_ROOT: root,
    TYPEORM_SYNC: 'true',
    NODE_ENV: 'test',
    JWT_ACCESS_SECRET: 'test-access-secret-min-32-characters!',
    MASTER_ENCRYPTION_KEY:
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ADMIN_BOOTSTRAP_USERNAME: 'admin',
    ADMIN_BOOTSTRAP_PASSWORD: 'E2eHarnessPassw0rd!Long',
    ADMIN_THROTTLE_LIMIT: '10000',
    ADMIN_THROTTLE_TTL_MS: '60000',
    MIN_FREE_BYTES: '0',
    ...env,
  });
  await fs.rm(db, { force: true });
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(root, { recursive: true });

  const moduleRef = await Test.createTestingModule({
    imports: [AdminAppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();

  const ds = app.get(DataSource);
  const storage = app.get(StorageService);
  const buckets = app.get(BucketsService, { strict: false });
  const accounts = app.get(ServiceAccountsService, { strict: false });
  const iam = app.get(IamPolicyService, { strict: false });
  const audit = app.get(AuditService, { strict: false });
  const health = app.get(HealthService, { strict: false });

  let now = 1_700_000_000_000;
  const cfg = parseMcpConfig({
    MCP_PUBLIC_S3_URL: 'https://cdn.example.test',
    MCP_READ_ONLY: opts.readOnly ? 'true' : 'false',
    MCP_MAX_PENDING_APPROVALS: '5',
    MCP_MAX_DELETE_OBJECTS: '50',
    ...Object.fromEntries(
      Object.entries(env).filter(([k]) => k.startsWith('MCP_')),
    ),
  });
  const approvals = new ApprovalService(
    ds.getRepository(McpApprovalEntity),
    audit,
    {
      ttlSec: cfg.limits.approvalTtlSec,
      maxPending: cfg.limits.maxPendingApprovals,
      clock: () => now,
    },
  );
  const metrics = new McpMetrics();
  const deps: ToolDeps = {
    cfg,
    storage,
    buckets,
    accounts,
    iam,
    audit,
    health,
    approvals,
    claims: ds.getRepository(McpSecretClaimEntity),
    accountRepo: ds.getRepository(ServiceAccountEntity),
    masterKey: process.env.MASTER_ENCRYPTION_KEY!,
    clock: () => now,
    adminBaseUrl: 'https://admin.example.test',
  };
  const registry = new ToolRegistry({
    readOnly: cfg.readOnly,
    audit,
    metrics,
    rate: new RateLimiter({ perMin: 100000, clock: () => now }),
    clock: () => now,
  });
  registry.registerAll(buildAllTools(deps));

  return {
    app,
    ds,
    storage,
    buckets,
    accounts,
    iam,
    audit,
    approvals,
    cfg,
    deps,
    registry,
    metrics,
    root,
    advance: (ms) => {
      now += ms;
    },
    call: (klass, tool, args, id = `${klass}-tok`) =>
      registry.call({ id, klass }, tool, args),
    auditRows: () =>
      ds.getRepository(AuditLogEntity).find({ order: { id: 'ASC' } }),
    close: async () => {
      await app.close();
      await fs.rm(db, { force: true });
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
