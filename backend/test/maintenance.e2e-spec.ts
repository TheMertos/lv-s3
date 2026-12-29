import * as fs from 'fs/promises';
import * as path from 'path';
import { startHarness, type Harness } from './helpers/s3-harness';
import { MaintenanceService } from '../src/modules/maintenance/maintenance.service';
import { MultipartService } from '../src/modules/multipart/multipart.service';

/** The real module graph: stale uploads and crash leftovers disappear, user data never does. */
describe('Maintenance on the real S3 app (e2e)', () => {
  let h: Harness;
  const B = 'maint-bkt';
  const HOUR = 3_600_000;

  const exists = (p: string) =>
    fs.stat(p).then(
      () => true,
      () => false,
    );
  const age = async (p: string, ms: number) => {
    const t = new Date(Date.now() - ms);
    await fs.utimes(p, t, t);
  };

  beforeAll(async () => {
    h = await startHarness('maint', { MAINTENANCE_ENABLED: 'false' });
    await h.createBucket(B);
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const svc = () => h.s3App.get(MaintenanceService);

  it('removes a stale temp file next to objects and keeps real objects, even old ones', async () => {
    await h.signed('PUT', `/${B}/keep/old-object.bin`, {
      body: Buffer.from('precious'),
    });
    const objPath = path.join(h.storageRoot, B, 'keep', 'old-object.bin');
    await age(objPath, 900 * 24 * HOUR);

    const stray = path.join(
      h.storageRoot,
      B,
      'keep',
      '.old-object.bin.lv-s3-upload-0123456789abcdef0123456789abcdef.tmp',
    );
    await fs.writeFile(stray, 'half an upload');
    await age(stray, 30 * HOUR);

    const young = path.join(
      h.storageRoot,
      B,
      'keep',
      '.other.bin.lv-s3-upload-fedcba9876543210fedcba9876543210.tmp',
    );
    await fs.writeFile(young, 'upload in progress');

    const r = await svc().runOnce();
    expect('removedFiles' in r && r.removedFiles).toBe(1);
    expect(await exists(stray)).toBe(false);
    expect(await exists(young)).toBe(true);
    expect(await exists(objPath)).toBe(true);
    expect(
      (await h.signed('GET', `/${B}/keep/old-object.bin`)).body.toString(),
    ).toBe('precious');
  });

  it('aborts an old in-progress multipart upload, frees its parts, and keeps a young one usable', async () => {
    const oldInit = await h.signed('POST', `/${B}/mp/old.bin?uploads`);
    const oldId = /<UploadId>([^<]+)</.exec(oldInit.body.toString())![1];
    await h.signed('PUT', `/${B}/mp/old.bin?partNumber=1&uploadId=${oldId}`, {
      body: Buffer.alloc(1000, 1),
    });
    const youngInit = await h.signed('POST', `/${B}/mp/young.bin?uploads`);
    const youngId = /<UploadId>([^<]+)</.exec(youngInit.body.toString())![1];
    const youngPart = await h.signed(
      'PUT',
      `/${B}/mp/young.bin?partNumber=1&uploadId=${youngId}`,
      {
        body: Buffer.alloc(1000, 2),
      },
    );

    // make the first upload look 10 days old in the database
    const mp = h.s3App.get(MultipartService);
    const repo = (
      mp as unknown as {
        uploads: { query: (q: string, p: unknown[]) => Promise<unknown> };
      }
    ).uploads;
    await repo.query(
      'UPDATE multipart_uploads SET created_at = ? WHERE upload_id = ?',
      [new Date(Date.now() - 10 * 24 * HOUR).toISOString(), oldId],
    );

    const r = await svc().runOnce();
    expect('abortedUploads' in r && r.abortedUploads).toBe(1);
    const partDir = path.join(h.storageRoot, '.lv-s3', 'multipart', oldId);
    expect(await exists(partDir)).toBe(false);
    // the aborted upload can no longer be completed
    const gone = await h.signed('POST', `/${B}/mp/old.bin?uploadId=${oldId}`, {
      body: Buffer.from(
        '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"x"</ETag></Part></CompleteMultipartUpload>',
      ),
    });
    expect(gone.status).toBeGreaterThanOrEqual(400);
    // the young one still completes
    const done = await h.signed(
      'POST',
      `/${B}/mp/young.bin?uploadId=${youngId}`,
      {
        body: Buffer.from(
          `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${youngPart.headers.etag}</ETag></Part></CompleteMultipartUpload>`,
        ),
      },
    );
    expect(done.status).toBe(200);
  });

  it('removes an orphan part directory (no database row) but not the directory of a live upload', async () => {
    const live = await h.signed('POST', `/${B}/mp/live.bin?uploads`);
    const liveId = /<UploadId>([^<]+)</.exec(live.body.toString())![1];
    await h.signed('PUT', `/${B}/mp/live.bin?partNumber=1&uploadId=${liveId}`, {
      body: Buffer.alloc(500, 3),
    });
    const liveDir = path.join(h.storageRoot, '.lv-s3', 'multipart', liveId);
    await age(liveDir, 40 * HOUR);
    for (const f of await fs.readdir(liveDir))
      await age(path.join(liveDir, f), 40 * HOUR);

    const orphan = path.join(
      h.storageRoot,
      '.lv-s3',
      'multipart',
      'crashed-upload-id',
    );
    await fs.mkdir(orphan, { recursive: true });
    await fs.writeFile(path.join(orphan, '1.part'), 'leftover');
    await age(path.join(orphan, '1.part'), 40 * HOUR);
    await age(orphan, 40 * HOUR);

    await svc().runOnce();
    expect(await exists(orphan)).toBe(false);
    expect(await exists(liveDir)).toBe(true);
  });

  it('a second pass right away finds nothing to do', async () => {
    const r = await svc().runOnce();
    expect(r).toMatchObject({
      abortedUploads: 0,
      removedFiles: 0,
      removedDirs: 0,
    });
  });
});
