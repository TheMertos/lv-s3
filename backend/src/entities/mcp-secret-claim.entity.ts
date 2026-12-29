import { Column, Entity, PrimaryColumn } from 'typeorm';
import { BIGINT_NUMBER_TRANSFORMER } from '../common/bigint-number.transformer';

/** One-time claim holding a sealed service-account secret until a human redeems it on the admin API. */
@Entity('mcp_secret_claims')
export class McpSecretClaimEntity {
  @PrimaryColumn({ name: 'id_hash', type: 'varchar', length: 64 })
  idHash!: string;

  @Column({ name: 'access_key', type: 'varchar', length: 64 })
  accessKey!: string;

  /** AES-256-GCM sealed secret key (see common/crypto-secret.ts), never plaintext. */
  @Column({ type: 'text' })
  ciphertext!: string;

  @Column({ name: 'created_by', type: 'varchar', length: 64 })
  createdBy!: string;

  @Column({
    name: 'expires_at',
    type: 'bigint',
    transformer: BIGINT_NUMBER_TRANSFORMER,
  })
  expiresAt!: number;
}
