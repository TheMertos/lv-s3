import * as fs from 'fs';
import * as path from 'path';
import type { INestApplicationContext } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { BucketsService } from '../buckets/buckets.service';
import { ServiceAccountsService } from '../service-accounts/service-accounts.service';
import { IamPolicyService } from '../iam/iam-policy.service';
import { AuditService } from '../audit/audit.service';
import { HealthService } from '../health/health.service';
import { McpApprovalEntity } from '../../entities/mcp-approval.entity';
import { McpSecretClaimEntity } from '../../entities/mcp-secret-claim.entity';
import { ServiceAccountEntity } from '../../entities/service-account.entity';
import { trustProxySetting } from '../../config/validate-env';
import { ApprovalService } from './approval.service';
import { AuthLockout } from './auth-lockout';
import { mcpMetrics, type McpMetrics } from './mcp-metrics';
import { parseMcpConfig, type McpConfig } from './mcp-config';
import { RateLimiter } from './rate-limiter';
import { TokenAuthenticator } from './token-auth';
import { ToolRegistry } from './tool-registry';
import { buildAllTools, type ToolDeps } from './tools';

export type McpRuntime = {
  cfg: McpConfig;
  registry: ToolRegistry;
  auth: TokenAuthenticator;
  lockout: AuthLockout;
  metrics: McpMetrics;
  audit: AuditService;
  deps: ToolDeps;
  version: string;
  trustProxy: number | false | string;
};

/** The package version, read the same way from `src/` (tests) and from `dist/` (production image). */
export function readVersion(): string {
  try {
    const p = path.resolve(__dirname, '../../../package.json');
    return (
      (JSON.parse(fs.readFileSync(p, 'utf8')) as { version?: string })
        .version ?? 'unknown'
    );
  } catch {
    return 'unknown';
  }
}

/**
 * Builds the MCP runtime on top of an existing Nest application (the main process) or application context (the stdio
 * entry). Everything comes from the container, so a tool calls the very same service instances the admin controllers
 * call: there is no second path to storage, the database or the key material.
 */
export function buildRuntime(
  app: INestApplicationContext,
  env: Record<string, string | undefined> = process.env,
): McpRuntime {
  const cfg = parseMcpConfig(env);
  const get = <T>(t: new (...a: never[]) => T): T =>
    app.get(t, { strict: false });
  const ds = get(DataSource);
  const audit = get(AuditService);
  const approvals = new ApprovalService(
    ds.getRepository(McpApprovalEntity),
    audit,
    {
      ttlSec: cfg.limits.approvalTtlSec,
      maxPending: cfg.limits.maxPendingApprovals,
    },
  );
  const version = readVersion();
  const deps: ToolDeps = {
    cfg,
    storage: get(StorageService),
    buckets: get(BucketsService),
    accounts: get(ServiceAccountsService),
    iam: get(IamPolicyService),
    audit,
    health: get(HealthService),
    approvals,
    claims: ds.getRepository(McpSecretClaimEntity),
    accountRepo: ds.getRepository(ServiceAccountEntity),
    masterKey: env.MASTER_ENCRYPTION_KEY ?? '',
    clock: () => Date.now(),
    adminBaseUrl: '',
    version,
  };
  const registry = new ToolRegistry({
    readOnly: cfg.readOnly,
    audit,
    metrics: mcpMetrics,
    rate: new RateLimiter({ perMin: cfg.limits.ratePerMin }),
  });
  registry.registerAll(buildAllTools(deps));
  const proxy = trustProxySetting();
  return {
    cfg,
    registry,
    auth: new TokenAuthenticator(cfg.tokens),
    lockout: new AuthLockout({
      limit: cfg.limits.authFailLimit,
      windowSec: cfg.limits.authFailWindowSec,
    }),
    metrics: mcpMetrics,
    audit,
    deps,
    version,
    trustProxy:
      proxy === undefined || proxy === false
        ? false
        : proxy === true
          ? 1
          : proxy,
  };
}
