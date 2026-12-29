import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { BIGINT_NUMBER_TRANSFORMER } from '../common/bigint-number.transformer';

/** Pending two-step approval of an MCP action. The approval id is never stored, only its SHA-256. */
@Entity('mcp_approvals')
export class McpApprovalEntity {
  @PrimaryColumn({ name: 'id_hash', type: 'varchar', length: 64 })
  idHash!: string;

  @Index()
  @Column({ name: 'token_id', type: 'varchar', length: 64 })
  tokenId!: string;

  @Column({ type: 'varchar', length: 64 })
  tool!: string;

  @Column({ name: 'payload_hash', type: 'varchar', length: 64 })
  payloadHash!: string;

  @Column({ name: 'summary_json', type: 'text' })
  summaryJson!: string;

  @Column({
    name: 'created_at',
    type: 'bigint',
    transformer: BIGINT_NUMBER_TRANSFORMER,
  })
  createdAt!: number;

  @Column({
    name: 'expires_at',
    type: 'bigint',
    transformer: BIGINT_NUMBER_TRANSFORMER,
  })
  expiresAt!: number;
}
