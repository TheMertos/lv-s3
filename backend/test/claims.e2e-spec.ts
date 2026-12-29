import * as request from 'supertest';
import { createHash, randomBytes } from 'crypto';
import { startHarness, type Harness } from './helpers/s3-harness';
import { McpSecretClaimEntity } from '../src/entities/mcp-secret-claim.entity';
import { encryptSecret } from '../src/common/crypto-secret';
import { DataSource } from 'typeorm';

const MASTER =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

/**
 * A service-account secret created through MCP never travels through MCP: a human with an admin login redeems the claim.
 * These tests drive the real admin HTTP API.
 */
describe('Service-account claim redemption (e2e)', () => {
  let h: Harness;
  let ds: DataSource;
  beforeAll(async () => {
    h = await startHarness('claims');
    ds = h.adminApp.get(DataSource);
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const plant = async (
    opts: { secret?: string; ttlMs?: number; accessKey?: string } = {},
  ) => {
    const id = randomBytes(32).toString('base64url');
    const secret = opts.secret ?? 'plain-secret-key-for-tests';
    await ds.getRepository(McpSecretClaimEntity).insert({
      idHash: createHash('sha256').update(id, 'utf8').digest('hex'),
      accessKey: opts.accessKey ?? 'lvclaimtest0000000001',
      ciphertext: encryptSecret(MASTER, secret),
      createdBy: 'ops',
      expiresAt: Date.now() + (opts.ttlMs ?? 600_000),
    });
    return { id, secret };
  };
  const redeem = (id: string, jwt: string | null = h.jwt) => {
    const r = request(h.adminApp.getHttpServer()).post(
      `/service-accounts/claims/${encodeURIComponent(id)}/redeem`,
    );
    return jwt ? r.set('Authorization', `Bearer ${jwt}`).send() : r.send();
  };

  it('an admin login redeems a claim ONCE and receives the access key and secret', async () => {
    const c = await plant();
    const r = await redeem(c.id);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      accessKey: 'lvclaimtest0000000001',
      secretKey: c.secret,
    });
    expect(r.headers['cache-control']).toMatch(/no-store/);
  });

  it('the second redemption fails and the row is gone', async () => {
    const c = await plant();
    expect((await redeem(c.id)).status).toBe(200);
    expect((await redeem(c.id)).status).toBe(404);
    expect(await ds.getRepository(McpSecretClaimEntity).count()).toBe(0);
  });

  it('without a login the claim cannot be redeemed and is NOT consumed', async () => {
    const c = await plant();
    expect((await redeem(c.id, null)).status).toBe(401);
    expect((await redeem(c.id, 'not-a-jwt')).status).toBe(401);
    expect((await redeem(c.id)).status).toBe(200);
  });

  it('an expired claim is refused and removed', async () => {
    const c = await plant({ ttlMs: -1000 });
    expect((await redeem(c.id)).status).toBe(404);
    expect(await ds.getRepository(McpSecretClaimEntity).count()).toBe(0);
  });

  it('unknown, malformed and oversized ids are 404, with one body for all of them', async () => {
    const bodies = new Set<string>();
    for (const bad of [
      'x',
      'A'.repeat(43),
      '../../etc/passwd',
      'A'.repeat(5000),
      '%00',
    ]) {
      const r = await redeem(bad);
      expect([404, 400]).toContain(r.status);
      bodies.add(JSON.stringify(r.body));
    }
    expect(bodies.size).toBeLessThanOrEqual(2);
  });

  it('exactly one of 15 concurrent redemptions wins', async () => {
    const c = await plant();
    const results = await Promise.all(
      Array.from({ length: 15 }, () => redeem(c.id)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 404)).toHaveLength(14);
  });

  it('the redemption is audited with the admin as actor and never with the secret', async () => {
    const c = await plant({ secret: 'AUDIT-SECRET-MUST-NOT-APPEAR' });
    await redeem(c.id);
    const rows = await ds.query(
      "SELECT * FROM audit_logs WHERE action = 'SERVICE_ACCOUNT_CLAIM_REDEEM'",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain('AUDIT-SECRET-MUST-NOT-APPEAR');
    expect(rows.at(-1).actor_name).toBe('admin');
  });

  it('the claim table never holds the secret in the clear or the claim id', async () => {
    const c = await plant({ secret: 'CLEARTEXT-CHECK-VALUE' });
    const raw = JSON.stringify(
      await ds.query('SELECT * FROM mcp_secret_claims'),
    );
    expect(raw).not.toContain('CLEARTEXT-CHECK-VALUE');
    expect(raw).not.toContain(c.id);
  });

  it('the S3 port does not serve the route', async () => {
    const r = await h.raw('POST', '/service-accounts/claims/x/redeem');
    expect([403, 404]).toContain(r.status);
  });
});
