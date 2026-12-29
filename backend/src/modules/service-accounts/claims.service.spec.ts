import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { McpSecretClaimEntity } from '../../entities/mcp-secret-claim.entity';
import { McpApprovals1730900000000 } from '../../migrations/1730900000000-McpApprovals';
import { encryptSecret } from '../../common/crypto-secret';
import { ClaimsService } from './claims.service';

const MASTER =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('ClaimsService.redeem (real SQLite)', () => {
  let dir: string;
  let ds: DataSource;
  let svc: ClaimsService;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-s3-claims-'));
    ds = await new DataSource({
      type: 'sqlite',
      database: path.join(dir, 'c.db'),
      entities: [McpSecretClaimEntity],
      migrations: [McpApprovals1730900000000],
      migrationsTableName: 'typeorm_migrations',
    }).initialize();
    await ds.runMigrations();
    const config = { getOrThrow: () => MASTER } as unknown as ConfigService;
    svc = new ClaimsService(ds.getRepository(McpSecretClaimEntity), config);
  });
  afterEach(async () => {
    await ds.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const plant = async (expiresAt = Date.now() + 600_000) => {
    const id = randomBytes(32).toString('base64url');
    await ds.getRepository(McpSecretClaimEntity).insert({
      idHash: createHash('sha256').update(id, 'utf8').digest('hex'),
      accessKey: 'lvunit',
      ciphertext: encryptSecret(MASTER, 'the-secret'),
      createdBy: 'ops',
      expiresAt,
    });
    return id;
  };

  it('returns the secret once', async () => {
    const id = await plant();
    await expect(svc.redeem(id)).resolves.toEqual({
      accessKey: 'lvunit',
      secretKey: 'the-secret',
    });
    await expect(svc.redeem(id)).resolves.toBeNull();
  });

  it('exactly one of 25 parallel redemptions wins', async () => {
    const id = await plant();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => svc.redeem(id)),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('refuses an expired claim and removes it', async () => {
    const id = await plant(Date.now() - 1);
    await expect(svc.redeem(id)).resolves.toBeNull();
    expect(await ds.getRepository(McpSecretClaimEntity).count()).toBe(0);
  });

  it('refuses malformed ids without touching the database', async () => {
    const repo = ds.getRepository(McpSecretClaimEntity);
    const spy = jest.spyOn(repo, 'findOne');
    for (const bad of ['', 'x', 'A'.repeat(42), 'A'.repeat(5000), '../x']) {
      await expect(svc.redeem(bad)).resolves.toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
  });
});
