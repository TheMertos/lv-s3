import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { Writable } from 'stream';
import { startHarness, type Harness, type Res } from './helpers/s3-harness';

/**
 * Disk full during an upload: the client must get a retryable S3 error, nothing partial may stay behind, and
 * an object that already existed under the key must be untouched. The failure is injected where the kernel
 * would raise it: on write() of the temp file (a genuine ENOSPC errno), through the real HTTP stack.
 */
const B = 'full-bkt';
const code = (r: Res) => /<Code>([^<]+)<\/Code>/.exec(r.body.toString())?.[1];
const BIG = Buffer.alloc(1_200_000, 0x61);

describe('Disk full handling (e2e)', () => {
  let h: Harness;
  const realCreateWriteStream = fsSync.createWriteStream;

  /** The client answer for a storage failure must not reveal the data directory, any absolute path or the errno. */
  function expectNoInternals(r: Res): void {
    const text = JSON.stringify(r.headers) + r.body.toString();
    expect(text).not.toContain(h.storageRoot);
    expect(text).not.toMatch(/\/(tmp|data|var|root|home)\//);
    expect(text).not.toMatch(/ENOSPC|EDQUOT|errno|syscall/i);
  }

  /** Lists every file below the bucket directory except sidecar metadata and the bucket meta file. */
  async function strayFiles(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === '.lv-s3') continue; // metadata + multipart staging are checked separately
          await walk(full);
        } else out.push(path.relative(path.join(h.storageRoot, B), full));
      }
    };
    await walk(path.join(h.storageRoot, B));
    return out.filter((f) => f !== '.lv-s3-bucket.json');
  }

  /** From now on every write to a file below the storage root fails with ENOSPC after `afterBytes` bytes. */
  function failWritesWithEnospc(afterBytes: number): void {
    jest.spyOn(fsSync, 'createWriteStream').mockImplementation(((
      p: fsSync.PathLike,
      opts?: unknown,
    ) => {
      const target = String(p);
      if (!target.startsWith(h.storageRoot)) {
        return realCreateWriteStream(p, opts as never);
      }
      const real = realCreateWriteStream(p, opts as never);
      let written = 0;
      const failing = new Writable({
        write(chunk: Buffer, _enc, cb) {
          written += chunk.length;
          if (written > afterBytes) {
            const err = Object.assign(
              new Error(`ENOSPC: no space left on device, write '${target}'`),
              { errno: -28, code: 'ENOSPC', syscall: 'write' },
            );
            cb(err);
            return;
          }
          real.write(chunk, cb);
        },
        final(cb) {
          real.end(cb);
        },
        destroy(err, cb) {
          real.destroy();
          cb(err);
        },
      });
      return failing as unknown as fsSync.WriteStream;
    }) as typeof fsSync.createWriteStream);
  }

  beforeAll(async () => {
    h = await startHarness('diskfull');
    await h.createBucket(B);
  }, 120000);
  afterAll(async () => {
    jest.restoreAllMocks();
    await h.close();
  });
  afterEach(() => jest.restoreAllMocks());

  it('PutObject: 503 ServiceUnavailable with Retry-After, no leftover temp file', async () => {
    failWritesWithEnospc(100_000);
    const r = await h.signed('PUT', `/${B}/full/new.bin`, { body: BIG });
    jest.restoreAllMocks();
    expect(r.status).toBe(503);
    expect(code(r)).toBe('ServiceUnavailable');
    expect(r.headers['retry-after']).toBeDefined();
    expectNoInternals(r);
    expect(await strayFiles()).toEqual([]);
    expect((await h.signed('HEAD', `/${B}/full/new.bin`)).status).toBe(404);
  });

  it('PutObject over an existing key: the OLD object survives byte for byte', async () => {
    const original = Buffer.from('original content that must survive');
    await h.signed('PUT', `/${B}/keep.txt`, { body: original });
    failWritesWithEnospc(10);
    const r = await h.signed('PUT', `/${B}/keep.txt`, { body: BIG });
    jest.restoreAllMocks();
    expect(r.status).toBe(503);
    expectNoInternals(r);
    const got = await h.signed('GET', `/${B}/keep.txt`);
    expect(got.body.equals(original)).toBe(true);
    expect((await strayFiles()).filter((f) => f !== 'keep.txt')).toEqual([]);
  });

  it('UploadPart: 503 and the earlier good part of the same upload is untouched', async () => {
    const init = await h.signed('POST', `/${B}/mp/big.bin?uploads`);
    const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
    const ok = await h.signed(
      'PUT',
      `/${B}/mp/big.bin?partNumber=1&uploadId=${uploadId}`,
      { body: BIG },
    );
    expect(ok.status).toBe(200);
    failWritesWithEnospc(50_000);
    const bad = await h.signed(
      'PUT',
      `/${B}/mp/big.bin?partNumber=2&uploadId=${uploadId}`,
      { body: BIG },
    );
    jest.restoreAllMocks();
    expect(bad.status).toBe(503);
    expect(code(bad)).toBe('ServiceUnavailable');
    expectNoInternals(bad);
    // part 1 can still be completed
    const done = await h.signed(
      'POST',
      `/${B}/mp/big.bin?uploadId=${uploadId}`,
      {
        body: Buffer.from(
          `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${ok.headers.etag}</ETag></Part></CompleteMultipartUpload>`,
        ),
      },
    );
    expect(done.status).toBe(200);
    expect((await h.signed('GET', `/${B}/mp/big.bin`)).body.equals(BIG)).toBe(
      true,
    );
  });

  it('CopyObject: 503, destination not created, source untouched', async () => {
    await h.signed('PUT', `/${B}/copy-src.bin`, { body: BIG });
    failWritesWithEnospc(10);
    const r = await h.signed('PUT', `/${B}/copy-dst.bin`, {
      headers: { 'x-amz-copy-source': `/${B}/copy-src.bin` },
    });
    jest.restoreAllMocks();
    expect(r.status).toBe(503);
    expectNoInternals(r);
    expect((await h.signed('HEAD', `/${B}/copy-dst.bin`)).status).toBe(404);
    expect((await h.signed('GET', `/${B}/copy-src.bin`)).body.equals(BIG)).toBe(
      true,
    );
    expect((await strayFiles()).sort()).not.toContain('copy-dst.bin');
  });

  it('the server keeps serving after a disk-full episode (no stuck state)', async () => {
    failWritesWithEnospc(10);
    await h.signed('PUT', `/${B}/after.bin`, { body: BIG });
    jest.restoreAllMocks();
    const ok = await h.signed('PUT', `/${B}/after2.bin`, {
      body: Buffer.from('fine'),
    });
    expect(ok.status).toBe(200);
    expect((await h.signed('GET', `/${B}/after2.bin`)).body.toString()).toBe(
      'fine',
    );
  });
});
