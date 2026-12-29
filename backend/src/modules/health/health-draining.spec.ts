import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { HealthService } from './health.service';
import { isDraining, setDraining } from '../../common/draining';
import type { DataSource } from 'typeorm';
import type { ConfigService } from '@nestjs/config';
import type { StorageService } from '../storage/storage.service';

describe('HealthService readiness while draining', () => {
  let root: string;
  let svc: HealthService;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-health-'));
    setDraining(false);
    svc = new HealthService(
      {
        query: jest.fn().mockResolvedValue([{ 1: 1 }]),
      } as unknown as DataSource,
      {} as unknown as StorageService,
      {
        get: (k: string) => (k === 'STORAGE_ROOT' ? root : undefined),
      } as unknown as ConfigService,
    );
  });
  afterEach(async () => {
    setDraining(false);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('is ready when healthy and not draining', async () => {
    const r = await svc.readiness();
    expect(r.ok).toBe(true);
  });

  it('is NOT ready once draining started, even though database and storage are fine (so the load balancer stops sending traffic first)', async () => {
    setDraining(true);
    const r = await svc.readiness();
    expect(r.ok).toBe(false);
    expect(r.checks.database.ok).toBe(true);
    expect(r.checks.storage.ok).toBe(true);
    expect((r as { draining?: boolean }).draining).toBe(true);
  });

  it('returns to ready if draining is cancelled (used by tests, harmless in production)', async () => {
    setDraining(true);
    setDraining(false);
    expect((await svc.readiness()).ok).toBe(true);
  });

  it('the flag is process wide and readable from anywhere', () => {
    expect(isDraining()).toBe(false);
    setDraining(true);
    expect(isDraining()).toBe(true);
  });
});
