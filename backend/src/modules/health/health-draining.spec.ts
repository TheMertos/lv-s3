import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { HealthService } from './health.service';
import { isDraining, setDraining } from '../../common/draining';
import type { DataSource } from 'typeorm';
import type { ConfigService } from '@nestjs/config';
import type { StorageService } from '../storage/storage.service';

describe('HealthService readiness while draining', () => {
  const freeBytes = jest.fn();
  let root: string;
  let svc: HealthService;
  const env: { MIN?: string } = {};

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-health-'));
    env.MIN = undefined;
    freeBytes.mockResolvedValue(10 * 1024 ** 3);
    setDraining(false);
    svc = new HealthService(
      {
        query: jest.fn().mockResolvedValue([{ 1: 1 }]),
      } as unknown as DataSource,
      {} as unknown as StorageService,
      {
        get: (k: string) =>
          k === 'STORAGE_ROOT'
            ? root
            : k === 'MIN_FREE_BYTES'
              ? env.MIN
              : undefined,
      } as unknown as ConfigService,
    );
    svc.freeBytes = freeBytes;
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

  describe('free space', () => {
    it('is ready with plenty of space and reports the free bytes', async () => {
      freeBytes.mockResolvedValue(5 * 1024 ** 3);
      const r = await svc.readiness();
      expect(r.ok).toBe(true);
      expect(r.checks.storage).toMatchObject({
        ok: true,
        freeBytes: 5 * 1024 ** 3,
      });
    });

    it('is NOT ready below the default threshold of 256 MiB, before writes start failing', async () => {
      freeBytes.mockResolvedValue(100 * 1024 ** 2);
      const r = await svc.readiness();
      expect(r.ok).toBe(false);
      expect(r.checks.storage.ok).toBe(false);
      expect(r.checks.storage.error).toMatch(/free space/i);
      expect(r.checks.storage).toMatchObject({ freeBytes: 100 * 1024 ** 2 });
    });

    it('exactly at the threshold is still ready (the limit is "below")', async () => {
      freeBytes.mockResolvedValue(256 * 1024 ** 2);
      expect((await svc.readiness()).ok).toBe(true);
    });

    it('MIN_FREE_BYTES configures the threshold', async () => {
      env.MIN = String(2 * 1024 ** 3);
      freeBytes.mockResolvedValue(1 * 1024 ** 3);
      expect((await svc.readiness()).ok).toBe(false);
    });

    it('MIN_FREE_BYTES=0 disables the check', async () => {
      env.MIN = '0';
      freeBytes.mockResolvedValue(0);
      expect((await svc.readiness()).ok).toBe(true);
    });

    it('garbage in MIN_FREE_BYTES keeps the default', async () => {
      env.MIN = 'lots';
      freeBytes.mockResolvedValue(100 * 1024 ** 2);
      expect((await svc.readiness()).ok).toBe(false);
    });

    it('if free space cannot be read the check does not fail readiness (an unknown is not an outage)', async () => {
      freeBytes.mockRejectedValue(new Error('statfs unsupported'));
      const r = await svc.readiness();
      expect(r.ok).toBe(true);
      expect(r.checks.storage.freeBytes).toBeUndefined();
    });
  });

  describe('failure messages are fixed strings (the probe is unauthenticated on the S3 port)', () => {
    it('a database error never reaches the answer', async () => {
      const bad = new HealthService(
        {
          query: jest
            .fn()
            .mockRejectedValue(
              new Error('SQLITE_ERROR: no such table users at /data/lv-s3.db'),
            ),
        } as unknown as DataSource,
        {} as unknown as StorageService,
        {
          get: (k: string) => (k === 'STORAGE_ROOT' ? root : undefined),
        } as unknown as ConfigService,
      );
      bad.freeBytes = freeBytes;
      const r = await bad.readiness();
      expect(r.checks.database).toEqual({
        ok: false,
        error: 'database not reachable',
      });
      expect(JSON.stringify(r)).not.toMatch(/SQLITE|\/data|users/);
    });

    it('a storage error never reveals the data directory', async () => {
      const blocker = path.join(root, 'blocker');
      await fs.writeFile(blocker, 'a file where a directory is needed');
      const bad = new HealthService(
        { query: jest.fn().mockResolvedValue([]) } as unknown as DataSource,
        {} as unknown as StorageService,
        {
          get: (k: string) =>
            k === 'STORAGE_ROOT' ? path.join(blocker, 'sub') : undefined,
        } as unknown as ConfigService,
      );
      bad.freeBytes = freeBytes;
      const r = await bad.readiness();
      expect(r.ok).toBe(false);
      expect(r.checks.storage).toEqual({
        ok: false,
        error: 'storage not writable',
      });
      expect(JSON.stringify(r)).not.toContain(root);
    });
  });
});
