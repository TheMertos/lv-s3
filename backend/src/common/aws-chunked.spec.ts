import { createHash, createHmac } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import {
  AwsChunkedError,
  createAwsChunkedDecoder,
  type SigningContext,
} from './aws-chunked';

/* ---------- independent encoder, written from the AWS documentation ---------- */

const sha256hex = (b: Buffer | string) =>
  createHash('sha256').update(b).digest('hex');
const hmac = (k: Buffer | string, d: string) =>
  createHmac('sha256', k).update(d, 'utf8').digest();

const ctx = (): SigningContext => {
  const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  const date = '20261229';
  const region = 'us-east-1';
  const kSigning = hmac(
    hmac(hmac(hmac('AWS4' + secret, date), region), 's3'),
    'aws4_request',
  );
  return {
    kSigning,
    amzDate: '20261229T120000Z',
    scope: `${date}/${region}/s3/aws4_request`,
    seedSignature: 'a'.repeat(64),
  };
};

function chunkSig(c: SigningContext, prev: string, data: Buffer): string {
  const sts = [
    'AWS4-HMAC-SHA256-PAYLOAD',
    c.amzDate,
    c.scope,
    prev,
    sha256hex(''),
    sha256hex(data),
  ].join('\n');
  return createHmac('sha256', c.kSigning).update(sts, 'utf8').digest('hex');
}

function trailerSig(
  c: SigningContext,
  prev: string,
  trailerText: string,
): string {
  // AWS: the canonical trailer is `name:value\n` per header (LF, not the CRLF of the wire format).
  const canonical = trailerText.replace(/\r\n/g, '\n');
  const sts = [
    'AWS4-HMAC-SHA256-TRAILER',
    c.amzDate,
    c.scope,
    prev,
    sha256hex(canonical),
  ].join('\n');
  return createHmac('sha256', c.kSigning).update(sts, 'utf8').digest('hex');
}

function encodeUnsigned(data: Buffer, chunk: number, trailer?: string): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length; i += chunk) {
    const d = data.subarray(i, i + chunk);
    parts.push(
      Buffer.from(`${d.length.toString(16)}\r\n`),
      d,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from('0\r\n'));
  if (trailer) parts.push(Buffer.from(trailer));
  parts.push(Buffer.from('\r\n'));
  return Buffer.concat(parts);
}

function encodeSigned(
  data: Buffer,
  chunk: number,
  c: SigningContext,
  trailer?: string,
): Buffer {
  const parts: Buffer[] = [];
  let prev = c.seedSignature;
  for (let i = 0; i < data.length; i += chunk) {
    const d = data.subarray(i, i + chunk);
    const sig = chunkSig(c, prev, d);
    parts.push(
      Buffer.from(`${d.length.toString(16)};chunk-signature=${sig}\r\n`),
      d,
      Buffer.from('\r\n'),
    );
    prev = sig;
  }
  const last = chunkSig(c, prev, Buffer.alloc(0));
  parts.push(Buffer.from(`0;chunk-signature=${last}\r\n`));
  if (trailer) {
    const ts = trailerSig(c, last, trailer);
    parts.push(
      Buffer.from(trailer),
      Buffer.from(`x-amz-trailer-signature:${ts}\r\n`),
    );
  }
  parts.push(Buffer.from('\r\n'));
  return Buffer.concat(parts);
}

async function decode(
  wire: Buffer,
  opts: Parameters<typeof createAwsChunkedDecoder>[0],
  split = 7,
) {
  const dec = createAwsChunkedDecoder(opts);
  const out: Buffer[] = [];
  dec.on('data', (c: Buffer) => out.push(c));
  const pieces: Buffer[] = [];
  for (let i = 0; i < wire.length; i += split)
    pieces.push(wire.subarray(i, i + split));
  await pipeline(Readable.from(pieces), dec);
  return { body: Buffer.concat(out), trailers: dec.trailers() };
}

const DATA = Buffer.from(
  Array.from({ length: 200_000 }, (_, i) => (i * 13 + 5) & 0xff),
);

describe('aws-chunked decoder: STREAMING-UNSIGNED-PAYLOAD-TRAILER', () => {
  it('decodes chunked payload and returns the trailer checksum', async () => {
    const trailer = 'x-amz-checksum-crc32:AAAAAA==\r\n';
    const { body, trailers } = await decode(
      encodeUnsigned(DATA, 65536, trailer),
      {
        mode: 'unsigned-trailer',
        decodedLength: DATA.length,
      },
    );
    expect(body.equals(DATA)).toBe(true);
    expect(trailers['x-amz-checksum-crc32']).toBe('AAAAAA==');
  });

  it('works when the wire is split byte by byte', async () => {
    const small = DATA.subarray(0, 1000);
    const { body } = await decode(
      encodeUnsigned(small, 300, 'x-amz-checksum-crc32:AAAAAA==\r\n'),
      { mode: 'unsigned-trailer', decodedLength: small.length },
      1,
    );
    expect(body.equals(small)).toBe(true);
  });

  it('decodes an empty payload', async () => {
    const { body } = await decode(
      encodeUnsigned(Buffer.alloc(0), 10, 'x-amz-checksum-crc32:AAAAAA==\r\n'),
      { mode: 'unsigned-trailer', decodedLength: 0 },
    );
    expect(body.length).toBe(0);
  });

  it('accepts uppercase hex chunk sizes', async () => {
    const d = Buffer.alloc(255, 7);
    const wire = Buffer.concat([
      Buffer.from('FF\r\n'),
      d,
      Buffer.from('\r\n0\r\n\r\n'),
    ]);
    const { body } = await decode(wire, {
      mode: 'unsigned-trailer',
      decodedLength: 255,
    });
    expect(body.length).toBe(255);
  });

  it('rejects a non-hex chunk header', async () => {
    const wire = Buffer.from('zz\r\nabc\r\n0\r\n\r\n');
    await expect(
      decode(wire, { mode: 'unsigned-trailer' }),
    ).rejects.toMatchObject({ code: 'InvalidRequest' });
  });

  it('rejects an absurdly long chunk header line', async () => {
    const wire = Buffer.from('1'.repeat(5000));
    await expect(
      decode(wire, { mode: 'unsigned-trailer' }),
    ).rejects.toMatchObject({ code: 'InvalidRequest' });
  });

  it('rejects a chunk larger than the allowed maximum', async () => {
    const wire = Buffer.from('ffffffff\r\n');
    await expect(
      decode(wire, { mode: 'unsigned-trailer', maxChunkBytes: 1024 }),
    ).rejects.toMatchObject({ code: 'InvalidRequest' });
  });

  it('rejects a missing CRLF after chunk data', async () => {
    const wire = Buffer.from('3\r\nabcXX0\r\n\r\n');
    await expect(
      decode(wire, { mode: 'unsigned-trailer' }),
    ).rejects.toMatchObject({ code: 'InvalidRequest' });
  });

  it('rejects a stream that ends before the final chunk (IncompleteBody)', async () => {
    const wire = encodeUnsigned(DATA.subarray(0, 100), 100).subarray(0, 50);
    await expect(
      decode(wire, { mode: 'unsigned-trailer' }),
    ).rejects.toMatchObject({ code: 'IncompleteBody' });
  });

  it('rejects a decoded length different from x-amz-decoded-content-length (IncompleteBody)', async () => {
    const wire = encodeUnsigned(
      DATA.subarray(0, 100),
      100,
      'x-amz-checksum-crc32:AAAAAA==\r\n',
    );
    await expect(
      decode(wire, { mode: 'unsigned-trailer', decodedLength: 101 }),
    ).rejects.toMatchObject({ code: 'IncompleteBody' });
  });

  it('rejects more data than declared as soon as it exceeds the declaration', async () => {
    const wire = encodeUnsigned(DATA.subarray(0, 100), 100);
    await expect(
      decode(wire, { mode: 'unsigned-trailer', decodedLength: 10 }),
    ).rejects.toMatchObject({ code: 'IncompleteBody' });
  });

  it('rejects an oversize trailer block', async () => {
    const wire = Buffer.concat([
      Buffer.from('0\r\n'),
      Buffer.from('x-amz-checksum-crc32:' + 'A'.repeat(20000) + '\r\n\r\n'),
    ]);
    await expect(
      decode(wire, { mode: 'unsigned-trailer' }),
    ).rejects.toMatchObject({ code: 'InvalidRequest' });
  });
});

describe('aws-chunked decoder: STREAMING-AWS4-HMAC-SHA256-PAYLOAD (signed chunks)', () => {
  it('verifies every chunk signature and returns the payload', async () => {
    const c = ctx();
    const { body } = await decode(encodeSigned(DATA, 65536, c), {
      mode: 'signed',
      signing: c,
      decodedLength: DATA.length,
    });
    expect(body.equals(DATA)).toBe(true);
  });

  it('rejects a flipped payload byte (SignatureDoesNotMatch)', async () => {
    const c = ctx();
    const wire = Buffer.from(encodeSigned(DATA, 65536, c));
    const idx = wire.indexOf(Buffer.from('\r\n')) + 2 + 100; // inside first chunk data
    wire[idx] ^= 0x01;
    await expect(
      decode(wire, { mode: 'signed', signing: c }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  });

  it('rejects a wrong chunk signature', async () => {
    const c = ctx();
    const wire = encodeSigned(DATA.subarray(0, 10), 10, c)
      .toString('latin1')
      .replace(/chunk-signature=[0-9a-f]/, 'chunk-signature=0');
    await expect(
      decode(Buffer.from(wire, 'latin1'), { mode: 'signed', signing: c }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  });

  it('rejects chunks signed with a different seed signature (chain broken)', async () => {
    const c = ctx();
    const wire = encodeSigned(DATA.subarray(0, 100), 50, c);
    const other = { ...c, seedSignature: 'b'.repeat(64) };
    await expect(
      decode(wire, { mode: 'signed', signing: other }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  });

  it('rejects two chunks swapped (chain order)', async () => {
    const c = ctx();
    const d1 = DATA.subarray(0, 40);
    const d2 = DATA.subarray(40, 80);
    const s1 = chunkSig(c, c.seedSignature, d1);
    const s2 = chunkSig(c, s1, d2);
    const fin = chunkSig(c, s2, Buffer.alloc(0));
    const mk = (d: Buffer, s: string) =>
      Buffer.concat([
        Buffer.from(`${d.length.toString(16)};chunk-signature=${s}\r\n`),
        d,
        Buffer.from('\r\n'),
      ]);
    const wire = Buffer.concat([
      mk(d2, s2),
      mk(d1, s1),
      Buffer.from(`0;chunk-signature=${fin}\r\n\r\n`),
    ]);
    await expect(
      decode(wire, { mode: 'signed', signing: c }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  });

  it('rejects a truncated stream missing the final chunk', async () => {
    const c = ctx();
    const full = encodeSigned(DATA.subarray(0, 100), 50, c);
    const cut = full.subarray(
      0,
      full.indexOf(Buffer.from('0;chunk-signature=')),
    );
    await expect(
      decode(cut, { mode: 'signed', signing: c }),
    ).rejects.toMatchObject({ code: 'IncompleteBody' });
  });

  it('requires chunk-signature when signed mode is used', async () => {
    const c = ctx();
    await expect(
      decode(encodeUnsigned(DATA.subarray(0, 10), 10), {
        mode: 'signed',
        signing: c,
      }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  });
});

describe('aws-chunked decoder: STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER', () => {
  const trailer = 'x-amz-checksum-sha256:abcd\r\n';

  it('verifies chunk and trailer signatures and exposes trailer values', async () => {
    const c = ctx();
    const { body, trailers } = await decode(
      encodeSigned(DATA, 50000, c, trailer),
      { mode: 'signed-trailer', signing: c, decodedLength: DATA.length },
    );
    expect(body.equals(DATA)).toBe(true);
    expect(trailers['x-amz-checksum-sha256']).toBe('abcd');
  });

  it('rejects a tampered trailer value (SignatureDoesNotMatch)', async () => {
    const c = ctx();
    const wire = encodeSigned(DATA.subarray(0, 100), 100, c, trailer)
      .toString('latin1')
      .replace('abcd', 'abce');
    await expect(
      decode(Buffer.from(wire, 'latin1'), {
        mode: 'signed-trailer',
        signing: c,
      }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  });

  it('rejects a missing trailer signature', async () => {
    const c = ctx();
    const full = encodeSigned(DATA.subarray(0, 100), 100, c, trailer).toString(
      'latin1',
    );
    const noSig = full.replace(/x-amz-trailer-signature:[0-9a-f]+\r\n/, '');
    await expect(
      decode(Buffer.from(noSig, 'latin1'), {
        mode: 'signed-trailer',
        signing: c,
      }),
    ).rejects.toMatchObject({ code: 'SignatureDoesNotMatch' });
  });
});

describe('AwsChunkedError', () => {
  it('carries an S3 code and HTTP status', () => {
    const e = new AwsChunkedError('IncompleteBody', 'x');
    expect(e.code).toBe('IncompleteBody');
    expect(e.status).toBe(400);
    expect(new AwsChunkedError('SignatureDoesNotMatch', 'x').status).toBe(403);
  });
});

describe('aws-chunked decoder against real SDK bytes', () => {
  // Captured from boto3 1.45.9 / botocore 1.45.9 PutObject over TLS (HTTP chunked framing already removed):
  // content-encoding aws-chunked, x-amz-content-sha256 STREAMING-UNSIGNED-PAYLOAD-TRAILER, trailer x-amz-checksum-crc32.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('path') as typeof import('path');
  const dir = path.join(__dirname, '../../test/fixtures');

  it('decodes the real boto3 stream, yields the original bytes and the CRC32 trailer', async () => {
    const wire = fs.readFileSync(
      path.join(dir, 'boto3-1.45.9-unsigned-trailer.body'),
    );
    const payload = fs.readFileSync(
      path.join(dir, 'boto3-1.45.9-unsigned-trailer.payload'),
    );
    const { body, trailers } = await decode(
      wire,
      { mode: 'unsigned-trailer', decodedLength: payload.length },
      4096,
    );
    expect(body.equals(payload)).toBe(true);
    expect(trailers['x-amz-checksum-crc32']).toBe('VCXj7A==');
  });
});
