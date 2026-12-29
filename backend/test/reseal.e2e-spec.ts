import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as request from 'supertest';
import { StorageService } from '../src/modules/storage/storage.service';
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * POST /buckets/:name/maintenance/reseal: rewrites v1 sealed objects as v2 (seekable chunk MACs), one object at a
 * time through a temp file and an atomic rename. Bytes, ETag and metadata stay what clients saw; the job is
 * restartable and never replaces an object that changed while it was being resealed.
 */
const DATA = crypto.randomBytes(300_000);
const SMALL = Buffer.from('tiny sealed object');

function sealedVersion(buf: Buffer): number {
  return buf.subarray(0, 4).toString('latin1') === 'LVSE' ? buf[4] : 0;
}

describe('reseal v1 -> v2 (e2e)', () => {
  let h: Harness;
  const B = 'reseal-bkt';

  beforeAll(async () => {
    delete process.env.AT_REST_FORMAT_VERSION; // objects are written as v1, the default
    h = await startHarness('reseal');
    await h.createBucket(B, { encryptAtRest: true });
    await h.createBucket('reseal-plain');
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const disk = (key: string, bucket = B) =>
    fs.readFile(path.join(h.storageRoot, bucket, key));
  const reseal = (bucket = B, token = h.jwt) =>
    request(h.adminApp.getHttpServer())
      .post(`/buckets/${bucket}/maintenance/reseal`)
      .set('Authorization', `Bearer ${token}`);

  it('rewrites a v1 object as v2 without changing bytes, ETag, type or user metadata', async () => {
    await h.signed('PUT', `/${B}/docs/big.bin`, {
      body: DATA,
      contentType: 'application/x-test',
      headers: { 'x-amz-meta-origin': 'before', 'cache-control': 'max-age=5' },
    });
    expect(sealedVersion(await disk('docs/big.bin'))).toBe(1);
    const before = await h.signed('HEAD', `/${B}/docs/big.bin`);

    const r = await reseal();
    expect([200, 201]).toContain(r.status);
    expect(r.body).toMatchObject({
      resealed: 1,
      alreadyV2: 0,
      changed: 0,
      failed: 0,
    });

    expect(sealedVersion(await disk('docs/big.bin'))).toBe(2);
    const after = await h.signed('HEAD', `/${B}/docs/big.bin`);
    expect(after.headers.etag).toBe(before.headers.etag);
    expect(after.headers['content-length']).toBe(String(DATA.length));
    expect(after.headers['content-type']).toBe('application/x-test');
    expect(after.headers['x-amz-meta-origin']).toBe('before');
    expect(after.headers['cache-control']).toBe('max-age=5');
    const got = await h.signed('GET', `/${B}/docs/big.bin`);
    expect(Buffer.compare(got.body as Buffer, DATA)).toBe(0);
    const ranged = await h.signed('GET', `/${B}/docs/big.bin`, {
      headers: { range: 'bytes=100000-100099' },
    });
    expect(ranged.status).toBe(206);
    expect(
      Buffer.compare(ranged.body as Buffer, DATA.subarray(100000, 100100)),
    ).toBe(0);
  });

  it('keeps the multipart ETag (md5-N) of a completed multipart object', async () => {
    const P = Buffer.alloc(8 * 1024 * 1024, 7);
    const init = await h.signed('POST', `/${B}/mp/obj.bin?uploads`);
    const uid = /<UploadId>([^<]+)<\/UploadId>/.exec(init.body.toString())![1];
    const etags: string[] = [];
    for (const n of [1, 2]) {
      const up = await h.signed(
        'PUT',
        `/${B}/mp/obj.bin?partNumber=${n}&uploadId=${uid}`,
        { body: n === 1 ? P : SMALL },
      );
      etags.push(String(up.headers.etag));
    }
    const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    const done = await h.signed('POST', `/${B}/mp/obj.bin?uploadId=${uid}`, {
      body: Buffer.from(xml),
      contentType: 'application/xml',
    });
    expect(done.status).toBe(200);
    const before = (await h.signed('HEAD', `/${B}/mp/obj.bin`)).headers.etag;
    expect(before).toMatch(/-2"$/);
    expect(sealedVersion(await disk('mp/obj.bin'))).toBe(1);

    const r = await reseal();
    expect(r.body.failed).toBe(0);
    expect(sealedVersion(await disk('mp/obj.bin'))).toBe(2);
    expect((await h.signed('HEAD', `/${B}/mp/obj.bin`)).headers.etag).toBe(
      before,
    );
  });

  it('is restartable: a second run finds nothing to do and touches no file', async () => {
    const f = path.join(h.storageRoot, B, 'docs', 'big.bin');
    const m1 = (await fs.stat(f)).mtimeMs;
    const r = await reseal();
    expect(r.body).toMatchObject({ resealed: 0, failed: 0 });
    expect(r.body.alreadyV2).toBeGreaterThanOrEqual(2);
    expect((await fs.stat(f)).mtimeMs).toBe(m1);
  });

  it('after the rewrite an object that is later replaced by a normal PUT is just a normal object', async () => {
    await h.signed('PUT', `/${B}/docs/big.bin`, { body: SMALL });
    const got = await h.signed('GET', `/${B}/docs/big.bin`);
    expect(Buffer.compare(got.body as Buffer, SMALL)).toBe(0);
  });

  it('a stale temp file of an earlier crashed run does not stop the next run and is not served', async () => {
    await h.signed('PUT', `/${B}/crash/a.bin`, { body: DATA });
    const dir = path.join(h.storageRoot, B, 'crash');
    const leftover = path.join(
      dir,
      `.a.bin.lv-s3-sealed-${'a'.repeat(32)}.tmp`,
    );
    await fs.writeFile(leftover, 'half written');
    const r = await reseal();
    expect({ failed: r.body.failed, failures: r.body.failures }).toEqual({
      failed: 0,
      failures: [],
    });
    expect(sealedVersion(await disk('crash/a.bin'))).toBe(2);
    const list = await h.signed('GET', `/${B}?list-type=2&prefix=crash%2F`);
    expect(list.body.toString()).not.toContain('lv-s3-sealed');
  });

  it('does not replace an object that changed while it was being resealed (size+mtime recheck)', async () => {
    const svc = h.s3App.get(StorageService);
    await h.signed('PUT', `/${B}/race/r.bin`, { body: DATA });
    const outcome = await svc.resealObject(B, 'race/r.bin', {
      afterSeal: async () => {
        // a client overwrites the key after the new copy was built but before it is published
        await h.signed('PUT', `/${B}/race/r.bin`, { body: SMALL });
      },
    });
    expect(outcome).toBe('changed');
    const got = await h.signed('GET', `/${B}/race/r.bin`);
    expect(Buffer.compare(got.body as Buffer, SMALL)).toBe(0);
    const left = (await fs.readdir(path.join(h.storageRoot, B, 'race'))).filter(
      (n) => n.endsWith('.tmp'),
    );
    expect(left).toEqual([]);
  });

  it('a corrupted v1 object is reported as failed, left exactly as it was, and does not stop the others', async () => {
    await h.signed('PUT', `/${B}/bad/ok.bin`, { body: DATA });
    await h.signed('PUT', `/${B}/bad/broken.bin`, { body: DATA });
    const full = path.join(h.storageRoot, B, 'bad', 'broken.bin');
    const buf = await fs.readFile(full);
    buf[buf.length - 5] ^= 1;
    await fs.writeFile(full, buf);
    const r = await reseal();
    expect(r.body.failures).toEqual(['bad/broken.bin']);
    expect(r.body.failed).toBe(1);
    expect(r.body.resealed).toBeGreaterThanOrEqual(1);
    expect(Buffer.compare(await fs.readFile(full), buf)).toBe(0);
    expect(sealedVersion(await disk('bad/ok.bin'))).toBe(2);
  });

  it('refuses a bucket that is not sealed (nothing to do) and an unknown bucket', async () => {
    expect((await reseal('reseal-plain')).status).toBe(400);
    expect((await reseal('no-such-bkt')).status).toBe(404);
  });

  it('needs an admin token', async () => {
    const r = await request(h.adminApp.getHttpServer()).post(
      `/buckets/${B}/maintenance/reseal`,
    );
    expect([401, 403]).toContain(r.status);
  });

  it('only one reseal per bucket at a time (second call while one runs is 409)', async () => {
    for (let i = 0; i < 6; i++)
      await h.signed('PUT', `/${B}/many/o${i}.bin`, { body: DATA });
    const [a, b] = await Promise.all([reseal(), reseal()]);
    const codes = [a.status, b.status].sort();
    expect(codes[1]).toBe(409);
    expect([200, 201]).toContain(codes[0]);
  });
});
