import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { MultipartService } from '../multipart/multipart.service';
import { StorageService } from '../storage/storage.service';
import { MaintenanceService } from './maintenance.service';

jest.mock('./stray-files', () => ({
  ...jest.requireActual('./stray-files'),
  cleanupStrayFiles: jest.fn(),
}));
import { cleanupStrayFiles } from './stray-files';

describe('MaintenanceService', () => {
  const abortOlderThan = jest.fn();
  const knownUploadIds = jest.fn();
  const cleanup = cleanupStrayFiles as jest.MockedFunction<
    typeof cleanupStrayFiles
  >;
  const env: Record<string, string | undefined> = {};

  async function make(): Promise<MaintenanceService> {
    const mod = await Test.createTestingModule({
      providers: [
        MaintenanceService,
        {
          provide: MultipartService,
          useValue: { abortOlderThan, knownUploadIds },
        },
        {
          provide: StorageService,
          useValue: { getRoot: () => '/data/storage' },
        },
        { provide: ConfigService, useValue: { get: (k: string) => env[k] } },
      ],
    }).compile();
    return mod.get(MaintenanceService);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(env)) delete env[k];
    abortOlderThan.mockResolvedValue(2);
    knownUploadIds.mockResolvedValue(new Set(['live-1']));
    cleanup.mockResolvedValue({ removed: 3, removedDirs: 1, bytes: 10 });
  });

  it('aborts stale uploads and removes stray files in one pass, reporting both', async () => {
    const svc = await make();
    const r = await svc.runOnce();
    expect(abortOlderThan).toHaveBeenCalledWith(7);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({
      abortedUploads: 2,
      removedFiles: 3,
      removedDirs: 1,
    });
  });

  it('passes the set of live upload ids so their part directories are kept', async () => {
    const svc = await make();
    await svc.runOnce();
    const opts = cleanup.mock.calls[0][1];
    expect(opts.isKnownUpload?.('live-1')).toBe(true);
    expect(opts.isKnownUpload?.('gone')).toBe(false);
  });

  it('uses a conservative default age for stray files (24 h) and honours configuration', async () => {
    const svc = await make();
    await svc.runOnce();
    expect(cleanup.mock.calls[0][1].maxAgeMs).toBe(24 * 3_600_000);
    env.MAINTENANCE_STRAY_MAX_AGE_HOURS = '48';
    env.MAINTENANCE_MULTIPART_MAX_AGE_DAYS = '3';
    const svc2 = await make();
    await svc2.runOnce();
    expect(cleanup.mock.calls[1][1].maxAgeMs).toBe(48 * 3_600_000);
    expect(abortOlderThan).toHaveBeenLastCalledWith(3);
  });

  it.each(['0.1', '0.5', '0.99'])(
    'raises a stray-file age of %s hours to the one hour floor (a temp file may be a slow upload still in progress)',
    async (hours) => {
      env.MAINTENANCE_STRAY_MAX_AGE_HOURS = hours;
      const svc = await make();
      await svc.runOnce();
      expect(cleanup.mock.calls[0][1].maxAgeMs).toBe(3_600_000);
    },
  );

  it('treats 0 as unusable configuration and keeps the 24 hour default', async () => {
    env.MAINTENANCE_STRAY_MAX_AGE_HOURS = '0';
    const svc = await make();
    await svc.runOnce();
    expect(cleanup.mock.calls[0][1].maxAgeMs).toBe(24 * 3_600_000);
  });

  it('ignores garbage configuration and keeps the defaults', async () => {
    env.MAINTENANCE_STRAY_MAX_AGE_HOURS = 'banana';
    env.MAINTENANCE_MULTIPART_MAX_AGE_DAYS = '-4';
    const svc = await make();
    await svc.runOnce();
    expect(cleanup.mock.calls[0][1].maxAgeMs).toBe(24 * 3_600_000);
    expect(abortOlderThan).toHaveBeenCalledWith(7);
  });

  it('is single-flight: a second call while one is running does not start another pass', async () => {
    let release!: () => void;
    abortOlderThan.mockReturnValue(
      new Promise<number>((r) => (release = () => r(0))),
    );
    const svc = await make();
    const first = svc.runOnce();
    const second = await svc.runOnce();
    expect(second).toEqual({ skipped: true });
    release();
    await first;
    expect(abortOlderThan).toHaveBeenCalledTimes(1);
  });

  it('a failure in one step does not stop the other, and the next pass can run', async () => {
    abortOlderThan.mockRejectedValueOnce(new Error('db locked'));
    const svc = await make();
    const r = await svc.runOnce();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ abortedUploads: 0, removedFiles: 3 });
    expect('errors' in r ? r.errors : undefined).toEqual(['abort-multipart']);
    const again = await svc.runOnce();
    expect(again).not.toEqual({ skipped: true });
  });

  it('does not start a timer when disabled (the default under test)', async () => {
    env.MAINTENANCE_ENABLED = 'false';
    const svc = await make();
    svc.onModuleInit();
    expect((svc as unknown as { timer: unknown }).timer).toBeNull();
    svc.onModuleDestroy();
  });

  it('starts a timer when enabled and stops it on destroy', async () => {
    env.MAINTENANCE_ENABLED = 'true';
    const svc = await make();
    svc.onModuleInit();
    expect((svc as unknown as { timer: unknown }).timer).not.toBeNull();
    svc.onModuleDestroy();
    expect((svc as unknown as { timer: unknown }).timer).toBeNull();
  });
});
