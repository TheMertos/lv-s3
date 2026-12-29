import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { McpSecretClaimEntity } from '../../entities/mcp-secret-claim.entity';
import { decryptSecret } from '../../common/crypto-secret';

const ID_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Hands the secret of a service account that was created through MCP to a human exactly once.
 *
 * The secret is sealed (AES-256-GCM, the project's own `encryptSecret`) when the account is created and sits in
 * `mcp_secret_claims` under the SHA-256 of the claim id; the id itself is never stored. Redemption is one
 * `DELETE ... WHERE id_hash = ?` whose affected-row count decides the single winner, so concurrent redemptions cannot
 * both succeed. An expired claim is removed and answered like an unknown one.
 */
@Injectable()
export class ClaimsService {
  constructor(
    @InjectRepository(McpSecretClaimEntity)
    private readonly repo: Repository<McpSecretClaimEntity>,
    private readonly config: ConfigService,
  ) {}

  /** @returns the access key and secret, or null when the claim is unknown, malformed, used or expired */
  async redeem(
    id: string,
    now: number = Date.now(),
  ): Promise<{ accessKey: string; secretKey: string } | null> {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const hash = createHash('sha256').update(id, 'utf8').digest('hex');
    const row = await this.repo.findOne({ where: { idHash: hash } });
    if (!row) return null;
    const del = await this.repo
      .createQueryBuilder()
      .delete()
      .where('id_hash = :hash', { hash })
      .execute();
    if (!del.affected) return null; // another caller won the race
    if (row.expiresAt < now) return null;
    const master = this.config.getOrThrow<string>('MASTER_ENCRYPTION_KEY');
    return {
      accessKey: row.accessKey,
      secretKey: decryptSecret(master, row.ciphertext),
    };
  }

  /** Removes expired claims; called opportunistically so unredeemed secrets do not linger. */
  async purgeExpired(now: number = Date.now()): Promise<number> {
    const res = await this.repo
      .createQueryBuilder()
      .delete()
      .where('expires_at < :now', { now })
      .execute();
    return res.affected ?? 0;
  }
}
