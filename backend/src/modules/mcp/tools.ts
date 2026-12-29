import type { Repository } from 'typeorm';
import type { StorageService } from '../storage/storage.service';
import type { BucketsService } from '../buckets/buckets.service';
import type { ServiceAccountsService } from '../service-accounts/service-accounts.service';
import type { IamPolicyService } from '../iam/iam-policy.service';
import type { AuditService } from '../audit/audit.service';
import type { HealthService } from '../health/health.service';
import type { McpSecretClaimEntity } from '../../entities/mcp-secret-claim.entity';
import type { ServiceAccountEntity } from '../../entities/service-account.entity';
import type { ApprovalService } from './approval.service';
import type { McpConfig } from './mcp-config';
import type { ToolDef } from './tool-registry';
import { readTools } from './tools-read';
import { writeTools } from './tools-write';
import { gatedTools } from './tools-gated';

/** Everything a tool may touch. Tools receive these services and nothing else: no filesystem path, no SQL, no HTTP client. */
export type ToolDeps = {
  cfg: McpConfig;
  storage: StorageService;
  buckets: BucketsService;
  accounts: ServiceAccountsService;
  iam: IamPolicyService;
  audit: AuditService;
  health: HealthService;
  approvals: ApprovalService;
  claims: Repository<McpSecretClaimEntity>;
  accountRepo: Repository<ServiceAccountEntity>;
  masterKey: string;
  clock: () => number;
  /** Base URL of the admin API (for the claim redemption hint). */
  adminBaseUrl: string;
  version?: string;
};

export function buildAllTools(d: ToolDeps): ToolDef[] {
  return [...readTools(d), ...writeTools(d), ...gatedTools(d)];
}
