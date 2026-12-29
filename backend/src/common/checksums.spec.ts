import { createHash } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import {
  Crc32,
  Crc32c,
  DigestError,
  createDigestTransform,
  parseChecksumHeaders,
  validateContentMd5Header,
} from './checksums';

const b64 = (b: Buffer) => b.toString('base64');
const u32be = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

describe('CRC32 / CRC32C known vectors', () => {
  it('CRC32("123456789") = 0xCBF43926', () => {
    const c = new Crc32();
    c.update(Buffer.from('123456789'));
    expect(c.digest().toString('hex')).toBe('cbf43926');
  });

  it('CRC32C("123456789") = 0xE3069283', () => {
    const c = new Crc32c();
    c.update(Buffer.from('123456789'));
    expect(c.digest().toString('hex')).toBe('e3069283');
  });

  it('empty input: CRC32 = 0, CRC32C = 0', () => {
    expect(new Crc32().digest().toString('hex')).toBe('00000000');
    expect(new Crc32c().digest().toString('hex')).toBe('00000000');
  });

  it('is incremental: any split gives the same result', () => {
    const data = Buffer.from(
      Array.from({ length: 10_000 }, (_, i) => (i * 31 + 7) & 0xff),
    );
    const whole = new Crc32c();
    whole.update(data);
    const parts = new Crc32c();
    parts.update(data.subarray(0, 1));
    parts.update(data.subarray(1, 4097));
    parts.update(data.subarray(4097));
    expect(parts.digest().toString('hex')).toBe(whole.digest().toString('hex'));
    const w2 = new Crc32();
    w2.update(data);
    const p2 = new Crc32();
    p2.update(data.subarray(0, 333));
    p2.update(data.subarray(333));
    expect(p2.digest().toString('hex')).toBe(w2.digest().toString('hex'));
  });

  it('CRC32C of 32 zero bytes = 0x8A9136AA (iSCSI vector)', () => {
    const c = new Crc32c();
    c.update(Buffer.alloc(32));
    expect(c.digest().toString('hex')).toBe('8a9136aa');
  });
});

describe('validateContentMd5Header', () => {
  it('accepts base64 of 16 bytes', () => {
    const md5 = createHash('md5').update('x').digest();
    expect(validateContentMd5Header(b64(md5))).toEqual(md5);
  });

  it.each(['', '!!!', 'abcd', b64(Buffer.alloc(15)), b64(Buffer.alloc(17))])(
    'rejects %p with InvalidDigest',
    (bad) => {
      expect(() => validateContentMd5Header(bad)).toThrow(DigestError);
      try {
        validateContentMd5Header(bad);
      } catch (e) {
        expect((e as DigestError).code).toBe('InvalidDigest');
      }
    },
  );
});

describe('parseChecksumHeaders', () => {
  it('returns nothing when no checksum is declared', () => {
    expect(parseChecksumHeaders({})).toBeUndefined();
  });

  it('parses one declared checksum with its expected raw bytes', () => {
    const sha = createHash('sha256').update('abc').digest();
    const r = parseChecksumHeaders({ 'x-amz-checksum-sha256': b64(sha) });
    expect(r).toMatchObject({
      algorithm: 'sha256',
      header: 'x-amz-checksum-sha256',
    });
    expect(r!.expected).toEqual(sha);
  });

  it('refuses two different algorithms at once with InvalidRequest', () => {
    expect(() =>
      parseChecksumHeaders({
        'x-amz-checksum-sha256': b64(Buffer.alloc(32)),
        'x-amz-checksum-crc32': b64(Buffer.alloc(4)),
      }),
    ).toThrow(DigestError);
  });

  it.each([
    ['x-amz-checksum-crc32', Buffer.alloc(5)],
    ['x-amz-checksum-crc32c', Buffer.alloc(3)],
    ['x-amz-checksum-sha1', Buffer.alloc(19)],
    ['x-amz-checksum-sha256', Buffer.alloc(31)],
  ])(
    'refuses %s of the wrong length with InvalidRequest/InvalidDigest',
    (h, v) => {
      expect(() => parseChecksumHeaders({ [h]: b64(v) })).toThrow(DigestError);
    },
  );

  it('ignores x-amz-checksum-algorithm-style hints that carry no value', () => {
    expect(
      parseChecksumHeaders({ 'x-amz-sdk-checksum-algorithm': 'CRC32' }),
    ).toBeUndefined();
  });
});

describe('createDigestTransform', () => {
  const data = Buffer.from(
    'The quick brown fox jumps over the lazy dog'.repeat(2000),
  );

  async function run(opts: Parameters<typeof createDigestTransform>[0]) {
    const t = createDigestTransform(opts);
    const sink: Buffer[] = [];
    t.on('data', (c: Buffer) => sink.push(c));
    await pipeline(
      Readable.from([data.subarray(0, 100), data.subarray(100)]),
      t,
    );
    return { out: Buffer.concat(sink), result: t.result() };
  }

  it('passes bytes through unchanged and computes md5 + sha256 + the requested checksum', async () => {
    const { out, result } = await run({
      md5: true,
      sha256: true,
      algorithm: 'crc32c',
    });
    expect(out.equals(data)).toBe(true);
    expect(result.md5!.toString('hex')).toBe(
      createHash('md5').update(data).digest('hex'),
    );
    expect(result.sha256!.toString('hex')).toBe(
      createHash('sha256').update(data).digest('hex'),
    );
    expect(result.checksum!.toString('hex')).toHaveLength(8);
    expect(result.size).toBe(data.length);
  });

  it.each(['sha1', 'sha256'] as const)('computes %s', async (algorithm) => {
    const { result } = await run({ algorithm });
    expect(result.checksum!.toString('hex')).toBe(
      createHash(algorithm).update(data).digest('hex'),
    );
  });

  it('computes crc32 matching the vector for a known payload', async () => {
    const t = createDigestTransform({ algorithm: 'crc32' });
    t.resume();
    await pipeline(Readable.from([Buffer.from('123456789')]), t);
    expect(t.result().checksum!.toString('hex')).toBe('cbf43926');
  });

  it('u32be helper sanity', () => {
    expect(u32be(0xcbf43926).toString('hex')).toBe('cbf43926');
  });
});
