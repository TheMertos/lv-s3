import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as request from 'supertest';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from '@aws-sdk/client-s3';
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * What the CNCF Distribution S3 driver (and the Corenty objstore client) need, driven by the REAL AWS SDK for JS v3
 * against the real S3 listener (openspec change registry-s3-operations).
 */
const B = 'reg-bkt';
const B2 = 'reg-bkt-2';
const OTHER = 'reg-private';
const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');
const MB = 1024 * 1024;

function client(h: Harness, ak = h.ak, sk = h.sk): S3Client {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://${h.host}`,
    forcePathStyle: true,
    maxAttempts: 1, // a server-side 500 must surface, not be hidden by an SDK retry
    credentials: { accessKeyId: ak, secretAccessKey: sk },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

async function body(r: { Body?: unknown }): Promise<Buffer> {
  const b = r.Body as { transformToByteArray(): Promise<Uint8Array> };
  return Buffer.from(await b.transformToByteArray());
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode as number;
  }
}

async function errName(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return (e as Error).name;
  }
}

describe('Registry-class S3 operations (e2e, AWS SDK v3)', () => {
  let h: Harness;
  let s3: S3Client;
  let scoped: S3Client;

  beforeAll(async () => {
    h = await startHarness('registry-ops');
    await h.createBucket(B);
    await h.createBucket(B2);
    await h.createBucket(OTHER);
    await h.createBucket('reg-sealed', { encryptAtRest: true });
    s3 = client(h);
    const created = await request(h.adminApp.getHttpServer())
      .post('/service-accounts')
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ label: 'registry', allowedBuckets: [B, B2] })
      .expect(201);
    scoped = client(
      h,
      (created.body.accessKey ?? created.body.accessKeyId) as string,
      (created.body.secretKey ?? created.body.secretAccessKey) as string,
    );
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  describe('parallel writers share one SQLite store', () => {
    it('16 parallel multipart uploads of 3 parts each all complete without a single 500', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 16 }, async (_, i) => {
          const Key = `par/${i}.bin`;
          const { UploadId } = await s3.send(
            new CreateMultipartUploadCommand({ Bucket: B, Key }),
          );
          const parts = await Promise.all(
            [1, 2, 3].map(async (PartNumber) => {
              const r = await s3.send(
                new UploadPartCommand({
                  Bucket: B,
                  Key,
                  UploadId,
                  PartNumber,
                  Body: Buffer.alloc(5 * MB + PartNumber, i + PartNumber),
                }),
              );
              return { PartNumber, ETag: r.ETag };
            }),
          );
          return s3.send(
            new CompleteMultipartUploadCommand({
              Bucket: B,
              Key,
              UploadId,
              MultipartUpload: { Parts: parts },
            }),
          );
        }),
      );
      expect(
        results
          .filter((r) => r.status === 'rejected')
          .map((r) => String((r as PromiseRejectedResult).reason)),
      ).toEqual([]);
      const head = await s3.send(
        new HeadObjectCommand({ Bucket: B, Key: 'par/7.bin' }),
      );
      expect(head.ContentLength).toBe(15 * MB + 6);
      expect(head.ETag).toMatch(/^"[0-9a-f]{32}-3"$/);
    }, 120000);

    it('parallel CopyObject of one source to 32 destinations all succeed and read back equal', async () => {
      const data = Buffer.from('copy-me-'.repeat(1000));
      await s3.send(
        new PutObjectCommand({ Bucket: B, Key: 'cp/src', Body: data }),
      );
      const rs = await Promise.allSettled(
        Array.from({ length: 32 }, (_, i) =>
          s3.send(
            new CopyObjectCommand({
              Bucket: B,
              Key: `cp/dst/${i}`,
              CopySource: `${B}/cp/src`,
            }),
          ),
        ),
      );
      expect(rs.filter((r) => r.status === 'rejected')).toEqual([]);
      for (const i of [0, 13, 31]) {
        const g = await s3.send(
          new GetObjectCommand({ Bucket: B, Key: `cp/dst/${i}` }),
        );
        expect((await body(g)).equals(data)).toBe(true);
      }
    }, 60000);
  });

  describe('ListMultipartUploads', () => {
    it('lists open uploads with prefix, markers, max-uploads and truncation; aborted and completed ones vanish', async () => {
      const ids: Record<string, string> = {};
      for (const k of ['lmu/a', 'lmu/b', 'lmu/b', 'lmu/c', 'other/x']) {
        const r = await s3.send(
          new CreateMultipartUploadCommand({ Bucket: B, Key: k }),
        );
        if (!ids[k]) ids[k] = r.UploadId as string;
      }
      const all = await s3.send(
        new ListMultipartUploadsCommand({ Bucket: B, Prefix: 'lmu/' }),
      );
      expect(all.IsTruncated).toBe(false);
      expect(all.Uploads?.map((u) => u.Key)).toEqual([
        'lmu/a',
        'lmu/b',
        'lmu/b',
        'lmu/c',
      ]);
      expect(all.Uploads?.[0].UploadId).toBe(ids['lmu/a']);
      expect(all.Uploads?.[0].Initiated).toBeInstanceOf(Date);
      expect(all.Uploads?.[0].StorageClass).toBe('STANDARD');

      const p1 = await s3.send(
        new ListMultipartUploadsCommand({
          Bucket: B,
          Prefix: 'lmu/',
          MaxUploads: 2,
        }),
      );
      expect(p1.Uploads?.length).toBe(2);
      expect(p1.IsTruncated).toBe(true);
      expect(p1.NextKeyMarker).toBe(p1.Uploads?.[1].Key);
      expect(p1.NextUploadIdMarker).toBe(p1.Uploads?.[1].UploadId);
      const p2 = await s3.send(
        new ListMultipartUploadsCommand({
          Bucket: B,
          Prefix: 'lmu/',
          MaxUploads: 2,
          KeyMarker: p1.NextKeyMarker,
          UploadIdMarker: p1.NextUploadIdMarker,
        }),
      );
      expect(p2.IsTruncated).toBe(false);
      const seen = [...(p1.Uploads ?? []), ...(p2.Uploads ?? [])].map(
        (u) => `${u.Key}#${u.UploadId}`,
      );
      expect(new Set(seen).size).toBe(4);
      expect(p2.Uploads?.length).toBe(2);

      const del = await s3.send(
        new ListMultipartUploadsCommand({
          Bucket: B,
          Prefix: 'lmu/',
          Delimiter: '/',
        }),
      );
      expect(del.Uploads?.length).toBe(4);
      expect(del.CommonPrefixes ?? []).toEqual([]);
      const top = await s3.send(
        new ListMultipartUploadsCommand({ Bucket: B, Delimiter: '/' }),
      );
      expect(top.CommonPrefixes?.map((c) => c.Prefix)).toEqual(
        expect.arrayContaining(['lmu/', 'other/']),
      );

      await s3.send(
        new AbortMultipartUploadCommand({
          Bucket: B,
          Key: 'lmu/a',
          UploadId: ids['lmu/a'],
        }),
      );
      const after = await s3.send(
        new ListMultipartUploadsCommand({ Bucket: B, Prefix: 'lmu/a' }),
      );
      expect(after.Uploads ?? []).toEqual([]);
    });

    it('is bucket-scoped and a scoped account cannot list another bucket', async () => {
      expect(
        await status(
          scoped.send(new ListMultipartUploadsCommand({ Bucket: OTHER })),
        ),
      ).toBe(403);
      expect(
        await status(
          scoped.send(new ListMultipartUploadsCommand({ Bucket: B })),
        ),
      ).toBe(200);
      expect(
        await errName(
          s3.send(new ListMultipartUploadsCommand({ Bucket: 'no-such-bkt' })),
        ),
      ).toBe('NoSuchBucket');
    });
  });

  describe('AbortMultipartUpload cleanup', () => {
    it('removes the part files from disk and the upload from the listing', async () => {
      const { UploadId } = await s3.send(
        new CreateMultipartUploadCommand({ Bucket: B, Key: 'abort/me' }),
      );
      await s3.send(
        new UploadPartCommand({
          Bucket: B,
          Key: 'abort/me',
          UploadId,
          PartNumber: 1,
          Body: Buffer.alloc(1024, 1),
        }),
      );
      const dir = path.join(
        h.storageRoot,
        '.lv-s3',
        'multipart',
        UploadId as string,
      );
      expect((await fs.readdir(dir)).length).toBeGreaterThan(0);
      await s3.send(
        new AbortMultipartUploadCommand({
          Bucket: B,
          Key: 'abort/me',
          UploadId,
        }),
      );
      await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
      const l = await s3.send(
        new ListMultipartUploadsCommand({ Bucket: B, Prefix: 'abort/' }),
      );
      expect(l.Uploads ?? []).toEqual([]);
    });
  });

  describe('CopyObject', () => {
    const src = Buffer.from('source-bytes');
    beforeAll(async () => {
      await s3.send(
        new PutObjectCommand({
          Bucket: B,
          Key: 'c/weird key/ü+x.txt',
          Body: src,
          ContentType: 'text/plain',
          Metadata: { owner: 'a' },
        }),
      );
    });

    it('copies inside a bucket: ETag, LastModified, metadata COPY', async () => {
      const r = await s3.send(
        new CopyObjectCommand({
          Bucket: B,
          Key: 'c/dst1',
          CopySource: encodeURI(`${B}/c/weird key/ü+x.txt`).replace(
            /\+/g,
            '%2B',
          ),
        }),
      );
      expect(r.CopyObjectResult?.ETag).toBe(`"${md5(src)}"`);
      expect(r.CopyObjectResult?.LastModified).toBeInstanceOf(Date);
      const h1 = await s3.send(
        new HeadObjectCommand({ Bucket: B, Key: 'c/dst1' }),
      );
      expect(h1.ContentType).toMatch(/^text\/plain/);
      expect(h1.Metadata?.owner).toBe('a');
    });

    it('accepts the whole copy source percent-encoded, with a leading slash, and virtual-style path forms', async () => {
      for (const cs of [
        encodeURIComponent(`${B}/c/weird key/ü+x.txt`),
        `/${encodeURI(`${B}/c/weird key/ü+x.txt`).replace(/\+/g, '%2B')}`,
      ]) {
        const r = await s3.send(
          new CopyObjectCommand({ Bucket: B, Key: 'c/dst2', CopySource: cs }),
        );
        expect(r.CopyObjectResult?.ETag).toBe(`"${md5(src)}"`);
      }
    });

    it('copies across buckets and with REPLACE metadata', async () => {
      await s3.send(
        new CopyObjectCommand({
          Bucket: B2,
          Key: 'x/dst',
          CopySource: `${B}/c/dst1`,
          MetadataDirective: 'REPLACE',
          ContentType: 'application/x-test',
          Metadata: { owner: 'b' },
        }),
      );
      const x = await s3.send(
        new HeadObjectCommand({ Bucket: B2, Key: 'x/dst' }),
      );
      expect(x.ContentType).toBe('application/x-test');
      expect(x.Metadata?.owner).toBe('b');
    });

    it('source missing -> NoSuchKey; source bucket missing -> NoSuchBucket; conditional headers -> 412', async () => {
      expect(
        await errName(
          s3.send(
            new CopyObjectCommand({
              Bucket: B,
              Key: 'c/n',
              CopySource: `${B}/nope`,
            }),
          ),
        ),
      ).toBe('NoSuchKey');
      expect(
        await errName(
          s3.send(
            new CopyObjectCommand({
              Bucket: B,
              Key: 'c/n',
              CopySource: `nobkt/nope`,
            }),
          ),
        ),
      ).toBe('NoSuchBucket');
      expect(
        await status(
          s3.send(
            new CopyObjectCommand({
              Bucket: B,
              Key: 'c/n',
              CopySource: `${B}/c/dst1`,
              CopySourceIfMatch: '"00000000000000000000000000000000"',
            }),
          ),
        ),
      ).toBe(412);
    });

    it('a scoped account can copy between its own buckets but cannot read another bucket through CopyObject (abuse)', async () => {
      await s3.send(
        new PutObjectCommand({
          Bucket: OTHER,
          Key: 'secret',
          Body: 'top-secret',
        }),
      );
      expect(
        await errName(
          scoped.send(
            new CopyObjectCommand({
              Bucket: B,
              Key: 'stolen',
              CopySource: `${OTHER}/secret`,
            }),
          ),
        ),
      ).toBe('AccessDenied');
      expect(
        await errName(
          scoped.send(
            new CopyObjectCommand({
              Bucket: OTHER,
              Key: 'planted',
              CopySource: `${B}/c/dst1`,
            }),
          ),
        ),
      ).toBe('AccessDenied');
      expect(
        await status(
          s3.send(new HeadObjectCommand({ Bucket: B, Key: 'stolen' })),
        ),
      ).toBe(404);
      expect(
        await status(
          s3.send(new HeadObjectCommand({ Bucket: OTHER, Key: 'planted' })),
        ),
      ).toBe(404);
      expect(
        await status(
          scoped.send(
            new CopyObjectCommand({
              Bucket: B2,
              Key: 'ok',
              CopySource: `${B}/c/dst1`,
            }),
          ),
        ),
      ).toBe(200);
    });
  });

  describe('UploadPartCopy', () => {
    it('builds an object from ranges of another one (registry blob Move/Commit), CopyPartResult has ETag and LastModified', async () => {
      const big = Buffer.alloc(11 * MB);
      for (let i = 0; i < big.length; i += 4099) big[i] = (i / 4099) & 0xff;
      await s3.send(
        new PutObjectCommand({ Bucket: B, Key: 'upc/src', Body: big }),
      );
      const { UploadId } = await s3.send(
        new CreateMultipartUploadCommand({ Bucket: B2, Key: 'upc/dst' }),
      );
      const ranges: [number, number][] = [
        [0, 5 * MB - 1],
        [5 * MB, 10 * MB - 1],
        [10 * MB, 11 * MB - 1],
      ];
      const parts = [];
      for (const [i, [a, b]] of ranges.entries()) {
        const r = await s3.send(
          new UploadPartCopyCommand({
            Bucket: B2,
            Key: 'upc/dst',
            UploadId,
            PartNumber: i + 1,
            CopySource: `${B}/upc/src`,
            CopySourceRange: `bytes=${a}-${b}`,
          }),
        );
        expect(r.CopyPartResult?.ETag).toBe(`"${md5(big.subarray(a, b + 1))}"`);
        expect(r.CopyPartResult?.LastModified).toBeInstanceOf(Date);
        parts.push({ PartNumber: i + 1, ETag: r.CopyPartResult?.ETag });
      }
      await s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: B2,
          Key: 'upc/dst',
          UploadId,
          MultipartUpload: { Parts: parts },
        }),
      );
      const got = await body(
        await s3.send(new GetObjectCommand({ Bucket: B2, Key: 'upc/dst' })),
      );
      expect(got.equals(big)).toBe(true);
    }, 60000);

    it('whole-object copy without a range; bad ranges are refused; a scoped account cannot reach another bucket (abuse)', async () => {
      await s3.send(
        new PutObjectCommand({
          Bucket: OTHER,
          Key: 'secret2',
          Body: 'classified',
        }),
      );
      const { UploadId } = await scoped.send(
        new CreateMultipartUploadCommand({ Bucket: B, Key: 'upc/abuse' }),
      );
      expect(
        await errName(
          scoped.send(
            new UploadPartCopyCommand({
              Bucket: B,
              Key: 'upc/abuse',
              UploadId,
              PartNumber: 1,
              CopySource: `${OTHER}/secret2`,
            }),
          ),
        ),
      ).toBe('AccessDenied');
      const parts = await scoped.send(
        new UploadPartCopyCommand({
          Bucket: B,
          Key: 'upc/abuse',
          UploadId,
          PartNumber: 1,
          CopySource: `${B}/cp/src`,
        }),
      );
      expect(parts.CopyPartResult?.ETag).toBeTruthy();
      expect(
        await status(
          s3.send(
            new UploadPartCopyCommand({
              Bucket: B,
              Key: 'upc/abuse',
              UploadId,
              PartNumber: 2,
              CopySource: `${B}/cp/src`,
              CopySourceRange: 'bytes=9999999-10000000',
            }),
          ),
        ),
      ).toBe(400);
    });
  });

  describe('DeleteObjects', () => {
    it('Quiet mode returns nothing for deleted keys; non-quiet lists them; absent keys count as deleted', async () => {
      for (const k of ['del/1', 'del/2', 'del/3']) {
        await s3.send(new PutObjectCommand({ Bucket: B, Key: k, Body: k }));
      }
      const quiet = await s3.send(
        new DeleteObjectsCommand({
          Bucket: B,
          Delete: {
            Quiet: true,
            Objects: [{ Key: 'del/1' }, { Key: 'del/ghost' }],
          },
        }),
      );
      expect(quiet.Deleted ?? []).toEqual([]);
      expect(quiet.Errors ?? []).toEqual([]);
      const loud = await s3.send(
        new DeleteObjectsCommand({
          Bucket: B,
          Delete: { Objects: [{ Key: 'del/2' }, { Key: 'del/3' }] },
        }),
      );
      expect(loud.Deleted?.map((d) => d.Key)).toEqual(['del/2', 'del/3']);
      const left = await s3.send(
        new ListObjectsV2Command({ Bucket: B, Prefix: 'del/' }),
      );
      expect(left.KeyCount).toBe(0);
    });

    it('takes 1000 keys, refuses 1001 (MalformedXML), and a scoped account cannot delete in another bucket', async () => {
      const keys = Array.from({ length: 1000 }, (_, i) => ({
        Key: `many/${i}`,
      }));
      const r = await s3.send(
        new DeleteObjectsCommand({
          Bucket: B,
          Delete: { Quiet: true, Objects: keys },
        }),
      );
      expect(r.Errors ?? []).toEqual([]);
      expect(
        await errName(
          s3.send(
            new DeleteObjectsCommand({
              Bucket: B,
              Delete: { Objects: [...keys, { Key: 'many/1000' }] },
            }),
          ),
        ),
      ).toBe('MalformedXML');
      await s3.send(
        new PutObjectCommand({ Bucket: OTHER, Key: 'keep', Body: 'k' }),
      );
      expect(
        await status(
          scoped.send(
            new DeleteObjectsCommand({
              Bucket: OTHER,
              Delete: { Objects: [{ Key: 'keep' }] },
            }),
          ),
        ),
      ).toBe(403);
      expect(
        await status(
          s3.send(new HeadObjectCommand({ Bucket: OTHER, Key: 'keep' })),
        ),
      ).toBe(200);
    });
  });

  describe.each([
    ['plain', B],
    ['sealed (encrypt at rest)', 'reg-sealed'],
  ])('Range GET on a %s bucket', (_name, bucket) => {
    const data = Buffer.from(
      Array.from({ length: 3 * MB + 17 }, (_, i) => (i * 7 + 3) & 0xff),
    );
    beforeAll(async () => {
      await s3.send(
        new PutObjectCommand({ Bucket: bucket, Key: 'rng/data', Body: data }),
      );
    }, 60000);

    it.each([
      ['bytes=0-4', 0, 4],
      ['bytes=100-', 100, data.length - 1],
      ['bytes=-5', data.length - 5, data.length - 1],
      [`bytes=${MB - 3}-${MB + 3}`, MB - 3, MB + 3],
      [`bytes=0-${data.length + 1000}`, 0, data.length - 1],
    ])(
      '%s -> 206 with Content-Range, Accept-Ranges and the exact bytes',
      async (range, a, b) => {
        const r = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: 'rng/data',
            Range: range,
          }),
        );
        expect(r.$metadata.httpStatusCode).toBe(206);
        expect(r.ContentRange).toBe(`bytes ${a}-${b}/${data.length}`);
        expect(r.AcceptRanges).toBe('bytes');
        expect(r.ContentLength).toBe(b - a + 1);
        expect((await body(r)).equals(data.subarray(a, b + 1))).toBe(true);
      },
    );

    it('an unsatisfiable range answers 416 with Content-Range bytes */size', async () => {
      const r = await h.signed('GET', `/${bucket}/rng/data`, {
        headers: { Range: `bytes=${data.length}-` },
      });
      expect(r.status).toBe(416);
      expect(r.headers['content-range']).toBe(`bytes */${data.length}`);
      expect(r.body.toString()).toContain('InvalidRange');
    });
  });

  describe('ETag and conditional reads', () => {
    it('PutObject/HeadObject/GetObject share the MD5 ETag; If-None-Match -> 304, If-Match mismatch -> 412', async () => {
      const data = Buffer.from('etag-body');
      const put = await s3.send(
        new PutObjectCommand({ Bucket: B, Key: 'e/one', Body: data }),
      );
      expect(put.ETag).toBe(`"${md5(data)}"`);
      expect(
        (await s3.send(new HeadObjectCommand({ Bucket: B, Key: 'e/one' })))
          .ETag,
      ).toBe(put.ETag);
      expect(
        (await s3.send(new GetObjectCommand({ Bucket: B, Key: 'e/one' }))).ETag,
      ).toBe(put.ETag);
      expect(
        await status(
          s3.send(
            new GetObjectCommand({
              Bucket: B,
              Key: 'e/one',
              IfNoneMatch: put.ETag,
            }),
          ),
        ),
      ).toBe(304);
      expect(
        await status(
          s3.send(
            new GetObjectCommand({ Bucket: B, Key: 'e/one', IfMatch: '"0"' }),
          ),
        ),
      ).toBe(412);
    });
  });

  describe('ListObjectsV2 as the registry Walk uses it', () => {
    it('delimiter, prefix, continuation token, start-after and slashes in keys', async () => {
      for (const k of ['w/a/1', 'w/a/2', 'w/b/1', 'w/c', 'w/e f']) {
        await s3.send(new PutObjectCommand({ Bucket: B, Key: k, Body: k }));
      }
      const top = await s3.send(
        new ListObjectsV2Command({ Bucket: B, Prefix: 'w/', Delimiter: '/' }),
      );
      expect(top.CommonPrefixes?.map((c) => c.Prefix)).toEqual([
        'w/a/',
        'w/b/',
      ]);
      expect(top.Contents?.map((c) => c.Key)).toEqual(['w/c', 'w/e f']);
      let token: string | undefined;
      const all: string[] = [];
      do {
        const p = await s3.send(
          new ListObjectsV2Command({
            Bucket: B,
            Prefix: 'w/',
            MaxKeys: 2,
            ContinuationToken: token,
          }),
        );
        all.push(...(p.Contents ?? []).map((c) => c.Key as string));
        token = p.NextContinuationToken;
      } while (token);
      expect(all).toEqual(['w/a/1', 'w/a/2', 'w/b/1', 'w/c', 'w/e f']);
      const after = await s3.send(
        new ListObjectsV2Command({
          Bucket: B,
          Prefix: 'w/',
          StartAfter: 'w/b/1',
        }),
      );
      expect(after.Contents?.map((c) => c.Key)).toEqual(['w/c', 'w/e f']);
    });
  });
});
