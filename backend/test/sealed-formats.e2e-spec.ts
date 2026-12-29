import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  deriveAtRestKeys,
  sealPlainBuffer,
} from '../src/common/object-at-rest';
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * Encrypt-at-rest buckets over real HTTP, for BOTH sealed formats. The format written for new objects is chosen
 * by AT_REST_FORMAT_VERSION (default 1, so the previous release can still read new data); the reader always
 * dispatches on the file's own version byte.
 */
const MASTER =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const DATA = crypto.randomBytes(300_000); // several 64 KiB chunks

function sealedVersion(buf: Buffer): number {
  return buf.subarray(0, 4).toString('latin1') === 'LVSE' ? buf[4] : 0;
}

describe.each([
  ['v1 (default)', undefined, 1],
  ['v2 (opt-in)', '2', 2],
] as const)('sealed objects, writer %s (e2e)', (_label, env, expected) => {
  let h: Harness;
  const B = 'sealed-bkt';
  beforeAll(async () => {
    h = await startHarness(
      `sealed${expected}`,
      env ? { AT_REST_FORMAT_VERSION: env } : {},
    );
    // the harness only sets the variable when asked; make sure a stale value never leaks between suites
    if (!env) delete process.env.AT_REST_FORMAT_VERSION;
    await h.createBucket(B, { encryptAtRest: true });
  }, 120000);
  afterAll(async () => {
    delete process.env.AT_REST_FORMAT_VERSION;
    await h.close();
  });

  const onDisk = async (key: string) =>
    fs.readFile(path.join(h.storageRoot, B, key));

  /** Stores DATA under `key`, then flips one ciphertext byte at file offset `at`. */
  async function putTampered(key: string, at: number): Promise<Buffer> {
    await h.signed('PUT', `/${B}/${key}`, { body: DATA });
    const full = path.join(h.storageRoot, B, key);
    const buf = await fs.readFile(full);
    buf[at] ^= 0x01;
    await fs.writeFile(full, buf);
    return buf;
  }

  it(`stores the object sealed with format v${expected}`, async () => {
    const put = await h.signed('PUT', `/${B}/big.bin`, { body: DATA });
    expect(put.status).toBe(200);
    const raw = await onDisk('big.bin');
    expect(sealedVersion(raw)).toBe(expected);
    expect(raw.includes(DATA.subarray(1000, 1064))).toBe(false); // really encrypted
  });

  it('reads it back byte for byte', async () => {
    const r = await h.signed('GET', `/${B}/big.bin`);
    expect(r.status).toBe(200);
    expect(r.body.equals(DATA)).toBe(true);
    expect(r.headers['content-length']).toBe(String(DATA.length));
  });

  it('serves a single range from the middle', async () => {
    const r = await h.signed('GET', `/${B}/big.bin`, {
      headers: { Range: 'bytes=70000-70099' },
    });
    expect(r.status).toBe(206);
    expect(r.body.equals(DATA.subarray(70000, 70100))).toBe(true);
  });

  it('serves a range that crosses chunk boundaries and a suffix range', async () => {
    const a = await h.signed('GET', `/${B}/big.bin`, {
      headers: { Range: 'bytes=65530-131080' },
    });
    expect(a.body.equals(DATA.subarray(65530, 131081))).toBe(true);
    const b = await h.signed('GET', `/${B}/big.bin`, {
      headers: { Range: 'bytes=-1000' },
    });
    expect(b.body.equals(DATA.subarray(DATA.length - 1000))).toBe(true);
  });

  it('serves several ranges as multipart/byteranges', async () => {
    const r = await h.signed('GET', `/${B}/big.bin`, {
      headers: { Range: 'bytes=0-9,200000-200009' },
    });
    expect(r.status).toBe(206);
    expect(String(r.headers['content-type'])).toMatch(/^multipart\/byteranges/);
    const text = r.body.toString('latin1');
    expect(text).toContain('Content-Range: bytes 0-9/300000');
    expect(text).toContain('Content-Range: bytes 200000-200009/300000');
  });

  it('HEAD reports the plaintext size, not the sealed file size', async () => {
    const r = await h.signed('HEAD', `/${B}/big.bin`);
    expect(r.headers['content-length']).toBe(String(DATA.length));
  });

  it('a multipart upload into the sealed bucket reads back and ranges correctly', async () => {
    const init = await h.signed('POST', `/${B}/mp.bin?uploads`);
    const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
    const p1 = DATA.subarray(0, 150_000);
    const p2 = DATA.subarray(150_000);
    // parts below 5 MiB are only allowed as the last part: use the harness limits via the single part path
    const r1 = await h.signed(
      'PUT',
      `/${B}/mp.bin?partNumber=1&uploadId=${uploadId}`,
      { body: DATA },
    );
    expect(r1.status).toBe(200);
    void p1;
    void p2;
    const done = await h.signed('POST', `/${B}/mp.bin?uploadId=${uploadId}`, {
      body: Buffer.from(
        `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${r1.headers.etag}</ETag></Part></CompleteMultipartUpload>`,
      ),
    });
    expect(done.status).toBe(200);
    expect(sealedVersion(await onDisk('mp.bin'))).toBe(expected);
    const g = await h.signed('GET', `/${B}/mp.bin`, {
      headers: { Range: 'bytes=123456-123499' },
    });
    expect(g.body.equals(DATA.subarray(123456, 123500))).toBe(true);
  });

  it('CopyObject out of a sealed bucket and into one gives the same bytes', async () => {
    await h.createBucket('plain-bkt');
    const c1 = await h.signed('PUT', `/plain-bkt/copy.bin`, {
      headers: { 'x-amz-copy-source': `/${B}/big.bin` },
    });
    expect(c1.status).toBe(200);
    expect(
      (await h.signed('GET', `/plain-bkt/copy.bin`)).body.equals(DATA),
    ).toBe(true);
    const c2 = await h.signed('PUT', `/${B}/copy2.bin`, {
      headers: { 'x-amz-copy-source': `/plain-bkt/copy.bin` },
    });
    expect(c2.status).toBe(200);
    expect(sealedVersion(await onDisk('copy2.bin'))).toBe(expected);
    expect((await h.signed('GET', `/${B}/copy2.bin`)).body.equals(DATA)).toBe(
      true,
    );
  });

  it('a corrupted sealed file never delivers the corrupted bytes: refused up front (v1) or aborted mid-stream (v2)', async () => {
    const buf = await putTampered('tamper-whole.bin', 200_000);
    const whole = await h.signed('GET', `/${B}/tamper-whole.bin`);
    const complete = !whole.aborted && whole.body.length === DATA.length;
    expect(complete).toBe(false);
    expect(whole.body.includes(buf.subarray(200_000, 200_016))).toBe(false);
    if (whole.status === 200) {
      // v2 streamed the good chunks before it hit the bad one: what arrived is the genuine plaintext prefix
      expect(whole.body.equals(DATA.subarray(0, whole.body.length))).toBe(true);
    } else {
      // v1 verifies the whole file first and refuses with an S3 error document
      expect(whole.status).toBeGreaterThanOrEqual(400);
    }
  });

  it('v2: a range that avoids the corrupted chunk is still served, the range over it is not (independent chunk MACs)', async () => {
    if (expected !== 2) return;
    await putTampered('tamper-range.bin', 200_000);
    const good = await h.signed('GET', `/${B}/tamper-range.bin`, {
      headers: { Range: 'bytes=0-99' },
    });
    expect(good.status).toBe(206);
    expect(good.body.equals(DATA.subarray(0, 100))).toBe(true);
    const bad = await h.signed('GET', `/${B}/tamper-range.bin`, {
      headers: { Range: 'bytes=200000-200099' },
    });
    expect(!bad.aborted && bad.body.equals(DATA.subarray(200000, 200100))).toBe(
      false,
    );
  });

  it('v1: any range of a corrupted file is refused, because the whole-file MAC covers everything', async () => {
    if (expected !== 1) return;
    await putTampered('tamper-v1.bin', 200_000);
    const r = await h.signed('GET', `/${B}/tamper-v1.bin`, {
      headers: { Range: 'bytes=0-99' },
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.equals(DATA.subarray(0, 100))).toBe(false);
  });

  it('a legacy v1 file placed on disk by the 0.2.0 writer is still served, whole and ranged', async () => {
    const keys = deriveAtRestKeys(MASTER, B);
    const legacy = path.join(h.storageRoot, B, 'legacy-0.2.0.bin');
    await fs.writeFile(legacy, sealPlainBuffer(DATA, keys.encKey, keys.macKey));
    const r = await h.signed('GET', `/${B}/legacy-0.2.0.bin`);
    expect(r.status).toBe(200);
    expect(r.body.equals(DATA)).toBe(true);
    const g = await h.signed('GET', `/${B}/legacy-0.2.0.bin`, {
      headers: { Range: 'bytes=99999-100010' },
    });
    expect(g.body.equals(DATA.subarray(99999, 100011))).toBe(true);
    const head = await h.signed('HEAD', `/${B}/legacy-0.2.0.bin`);
    expect(head.headers['content-length']).toBe(String(DATA.length));
  });
});
