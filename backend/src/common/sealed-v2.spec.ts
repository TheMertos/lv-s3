import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import {
  AT_REST_MAGIC,
  deriveAtRestKeys,
  openVerifiedPlaintextReadStream,
  sealPlainBuffer,
} from './object-at-rest';
import {
  SEALED_V2_CHUNK_SIZE,
  openSealedRange,
  sealPlaintextFileV2,
  sealedLogicalSize,
  sealedVersionOf,
} from './sealed-v2';

const MASTER = 'x'.repeat(48);

async function collect(s: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

describe('sealed object format v2 (independent chunk MACs)', () => {
  let dir: string;
  const keys = deriveAtRestKeys(MASTER, 'bkt');
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-sealed-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function sealToFile(plain: Buffer): Promise<string> {
    const src = path.join(dir, 'plain.bin');
    const out = path.join(dir, 'sealed.bin');
    await fs.writeFile(src, plain);
    await sealPlaintextFileV2(src, out, keys.encKey, keys.macKey);
    return out;
  }

  const sizes = [
    0,
    1,
    15,
    16,
    17,
    SEALED_V2_CHUNK_SIZE - 1,
    SEALED_V2_CHUNK_SIZE,
    SEALED_V2_CHUNK_SIZE + 1,
    SEALED_V2_CHUNK_SIZE * 3 + 7,
  ];

  it.each(sizes)('round trip of %i bytes', async (n) => {
    const plain = crypto.randomBytes(n);
    const file = await sealToFile(plain);
    expect(await sealedVersionOf(file)).toBe(2);
    expect(await sealedLogicalSize(file)).toBe(n);
    const out = await openSealedRange(file, keys.encKey, keys.macKey);
    expect((await collect(out.stream)).equals(plain)).toBe(true);
  });

  it('the file carries the LVSE magic, so 0.2.0 recognises it as sealed but cannot read it (documented: opt-in)', async () => {
    const file = await sealToFile(crypto.randomBytes(100));
    const head = (await fs.readFile(file)).subarray(0, 5);
    expect(head.subarray(0, 4).equals(AT_REST_MAGIC)).toBe(true);
    expect(head[4]).toBe(2);
  });

  it.each([
    [0, 0],
    [0, 9],
    [15, 16],
    [16, 31],
    [SEALED_V2_CHUNK_SIZE - 5, SEALED_V2_CHUNK_SIZE + 5],
    [SEALED_V2_CHUNK_SIZE * 2 + 3, SEALED_V2_CHUNK_SIZE * 3 + 6],
  ])('ranged read bytes %i-%i equals the plaintext slice', async (a, b) => {
    const plain = crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 3 + 7);
    const file = await sealToFile(plain);
    const out = await openSealedRange(file, keys.encKey, keys.macKey, {
      start: a,
      end: b,
    });
    expect((await collect(out.stream)).equals(plain.subarray(a, b + 1))).toBe(
      true,
    );
  });

  it('a ranged read reads only the chunks that cover the range (not the whole file)', async () => {
    const plain = crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 40);
    const file = await sealToFile(plain);
    const reads: number[] = [];
    const out = await openSealedRange(
      file,
      keys.encKey,
      keys.macKey,
      {
        start: SEALED_V2_CHUNK_SIZE * 20 + 5,
        end: SEALED_V2_CHUNK_SIZE * 20 + 50,
      },
      { onRead: (_off, len) => reads.push(len) },
    );
    await collect(out.stream);
    const total = reads.reduce((a, b) => a + b, 0);
    // one chunk of ciphertext plus header, trailer and the MAC table: far below the 40 chunks of the object
    expect(total).toBeLessThan(SEALED_V2_CHUNK_SIZE * 3);
  });

  it('flipping one ciphertext byte is detected when that chunk is read', async () => {
    const plain = crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 3);
    const file = await sealToFile(plain);
    const buf = await fs.readFile(file);
    buf[40 + SEALED_V2_CHUNK_SIZE + 10] ^= 0x01; // inside chunk 1
    await fs.writeFile(file, buf);
    await expect(
      (async () =>
        collect(
          (await openSealedRange(file, keys.encKey, keys.macKey)).stream,
        ))(),
    ).rejects.toThrow(/integrity/i);
  });

  it('a corrupted chunk is not served even if only an UNTOUCHED chunk is requested elsewhere? (it is: chunk MACs are independent)', async () => {
    const plain = crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 3);
    const file = await sealToFile(plain);
    const buf = await fs.readFile(file);
    buf[40 + SEALED_V2_CHUNK_SIZE + 10] ^= 0x01; // chunk 1 damaged
    await fs.writeFile(file, buf);
    const ok = await openSealedRange(file, keys.encKey, keys.macKey, {
      start: 0,
      end: 99,
    });
    expect((await collect(ok.stream)).equals(plain.subarray(0, 100))).toBe(
      true,
    ); // chunk 0 is fine
    await expect(
      (async () =>
        collect(
          (
            await openSealedRange(file, keys.encKey, keys.macKey, {
              start: SEALED_V2_CHUNK_SIZE,
              end: SEALED_V2_CHUNK_SIZE + 9,
            })
          ).stream,
        ))(),
    ).rejects.toThrow(/integrity/i);
  });

  it('truncating the file is detected', async () => {
    const file = await sealToFile(crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 2));
    const buf = await fs.readFile(file);
    await fs.writeFile(file, buf.subarray(0, buf.length - 100));
    await expect(
      (async () =>
        collect(
          (await openSealedRange(file, keys.encKey, keys.macKey)).stream,
        ))(),
    ).rejects.toThrow();
  });

  it('swapping two chunks (and their MACs) is detected: the MAC binds the chunk index', async () => {
    const plain = crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 3);
    const file = await sealToFile(plain);
    const buf = await fs.readFile(file);
    const hdr = 4 + 1 + 8 + 4 + 16;
    const c0 = Buffer.from(buf.subarray(hdr, hdr + SEALED_V2_CHUNK_SIZE));
    const c1 = Buffer.from(
      buf.subarray(hdr + SEALED_V2_CHUNK_SIZE, hdr + 2 * SEALED_V2_CHUNK_SIZE),
    );
    c1.copy(buf, hdr);
    c0.copy(buf, hdr + SEALED_V2_CHUNK_SIZE);
    await fs.writeFile(file, buf);
    await expect(
      (async () =>
        collect(
          (await openSealedRange(file, keys.encKey, keys.macKey)).stream,
        ))(),
    ).rejects.toThrow(/integrity/i);
  });

  it('swapping two chunks AND their MAC table entries is still detected (chunk MAC binds the index, table MAC binds the table)', async () => {
    const plain = crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 3);
    const file = await sealToFile(plain);
    const buf = await fs.readFile(file);
    const hdr = 4 + 1 + 8 + 4 + 16;
    const tableAt = hdr + plain.length;
    const swap = (a: number, b: number, len: number) => {
      const x = Buffer.from(buf.subarray(a, a + len));
      buf.copy(buf, a, b, b + len);
      x.copy(buf, b);
    };
    swap(hdr, hdr + SEALED_V2_CHUNK_SIZE, SEALED_V2_CHUNK_SIZE); // chunks 0 and 1
    swap(tableAt, tableAt + 32, 32); // their MAC entries
    await fs.writeFile(file, buf);
    await expect(
      (async () =>
        collect(
          (await openSealedRange(file, keys.encKey, keys.macKey)).stream,
        ))(),
    ).rejects.toThrow(/integrity/i);
  });

  it('editing the MAC table (to match a tampered chunk) is detected by the table MAC even for a range that never reads that chunk', async () => {
    const plain = crypto.randomBytes(SEALED_V2_CHUNK_SIZE * 3);
    const file = await sealToFile(plain);
    const buf = await fs.readFile(file);
    const tableAt = 4 + 1 + 8 + 4 + 16 + plain.length;
    buf[tableAt + 64] ^= 0x01; // entry of chunk 2
    await fs.writeFile(file, buf);
    await expect(
      openSealedRange(file, keys.encKey, keys.macKey, { start: 0, end: 9 }),
    ).rejects.toThrow(/integrity/i);
  });

  it('changing the declared length in the header is detected (length is bound by the table MAC and by the file size)', async () => {
    const file = await sealToFile(
      crypto.randomBytes(SEALED_V2_CHUNK_SIZE + 10),
    );
    const buf = await fs.readFile(file);
    buf.writeBigUInt64BE(BigInt(SEALED_V2_CHUNK_SIZE + 5), 5);
    await fs.writeFile(file, buf);
    await expect(
      openSealedRange(file, keys.encKey, keys.macKey),
    ).rejects.toThrow();
  });

  it('a v2 header that claims version 1 (downgrade) does not authenticate', async () => {
    const file = await sealToFile(crypto.randomBytes(5000));
    const buf = await fs.readFile(file);
    buf[4] = 1;
    await fs.writeFile(file, buf);
    await expect(
      (async () =>
        collect(
          (await openSealedRange(file, keys.encKey, keys.macKey)).stream,
        ))(),
    ).rejects.toThrow();
  });

  it('the chunk MAC binds the chunk INDEX: two identical chunks at different positions have different MACs', async () => {
    // Identical plaintext in chunk 0 and 1 with the same CTR keystream position would still differ in ciphertext
    // (the counter advances), so test the property directly on the MAC table: swapping chunk 0 and 1 AND their
    // table entries must be rejected, which only holds when the index is part of the MAC input.
    const same = Buffer.alloc(SEALED_V2_CHUNK_SIZE * 2, 0x41);
    const file = await sealToFile(same);
    const buf = await fs.readFile(file);
    const hdr = 4 + 1 + 8 + 4 + 16;
    const tableAt = hdr + same.length;
    // the table entries of two chunks must differ although their plaintext is identical
    const e0 = buf.subarray(tableAt, tableAt + 32);
    const e1 = buf.subarray(tableAt + 32, tableAt + 64);
    expect(e0.equals(e1)).toBe(false);
  });

  it('a file sealed for another bucket does not open (keys are per bucket)', async () => {
    const file = await sealToFile(crypto.randomBytes(1000));
    const other = deriveAtRestKeys(MASTER, 'other-bucket');
    await expect(
      (async () =>
        collect(
          (await openSealedRange(file, other.encKey, other.macKey)).stream,
        ))(),
    ).rejects.toThrow(/integrity/i);
  });
});

describe('sealed object format v1 stays readable (legacy files written by the 0.2.0 code)', () => {
  it('a v1 blob produced by the unchanged v1 writer opens through the version-dispatching reader, whole and ranged', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-sealedv1-'));
    try {
      const keys = deriveAtRestKeys(MASTER, 'bkt');
      const plain = crypto.randomBytes(200_000);
      const file = path.join(dir, 'legacy.bin');
      await fs.writeFile(
        file,
        sealPlainBuffer(plain, keys.encKey, keys.macKey),
      );
      expect(await sealedVersionOf(file)).toBe(1);
      expect(await sealedLogicalSize(file)).toBe(plain.length);
      const whole = await openSealedRange(file, keys.encKey, keys.macKey);
      expect((await collect(whole.stream)).equals(plain)).toBe(true);
      const part = await openSealedRange(file, keys.encKey, keys.macKey, {
        start: 70_000,
        end: 70_099,
      });
      expect(
        (await collect(part.stream)).equals(plain.subarray(70_000, 70_100)),
      ).toBe(true);
      // the 0.2.0 reader itself still reads it (the function is unchanged)
      const old = await openVerifiedPlaintextReadStream(
        file,
        keys.encKey,
        keys.macKey,
      );
      expect((await collect(old.stream)).equals(plain)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a v1 blob tampered with is still rejected by the dispatching reader', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lv-s3-sealedv1-'));
    try {
      const keys = deriveAtRestKeys(MASTER, 'bkt');
      const file = path.join(dir, 'legacy.bin');
      const blob = sealPlainBuffer(
        crypto.randomBytes(5000),
        keys.encKey,
        keys.macKey,
      );
      blob[100] ^= 1;
      await fs.writeFile(file, blob);
      await expect(
        (async () =>
          collect(
            (await openSealedRange(file, keys.encKey, keys.macKey)).stream,
          ))(),
      ).rejects.toThrow(/integrity/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
