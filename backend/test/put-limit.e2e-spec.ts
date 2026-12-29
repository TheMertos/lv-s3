import { createHash } from 'crypto';
import { startHarness, type Harness } from './helpers/s3-harness';
import { signS3Request } from './helpers/sigv4-s3-sign';

/**
 * The single-PUT size limit must hold for every upload framing, not only for a plain body:
 * with aws-chunked the bytes on the wire include chunk headers, so the limit applies to the DECODED size and a
 * client cannot declare a small x-amz-decoded-content-length and stream more.
 */
describe('Single PUT size limit for every framing (e2e)', () => {
  let h: Harness;
  const B = 'limit-bkt';
  const original = process.env.S3_MAX_SINGLE_PUT_BYTES;

  beforeAll(async () => {
    h = await startHarness('putlimit');
    await h.createBucket(B);
  }, 120000);
  afterAll(async () => {
    if (original === undefined) delete process.env.S3_MAX_SINGLE_PUT_BYTES;
    else process.env.S3_MAX_SINGLE_PUT_BYTES = original;
    await h.close();
  });
  beforeEach(() => {
    process.env.S3_MAX_SINGLE_PUT_BYTES = '1000';
  });

  const code = (b: Buffer) => /<Code>([^<]+)<\/Code>/.exec(b.toString())?.[1];

  /** Unsigned-payload aws-chunked body (what SDKs send over TLS). `declared` is x-amz-decoded-content-length. */
  async function putChunked(key: string, data: Buffer, declared: number) {
    const framed = Buffer.concat([
      Buffer.from(`${data.length.toString(16)}\r\n`),
      data,
      Buffer.from('\r\n0\r\n\r\n'),
    ]);
    const headers = signS3Request({
      method: 'PUT',
      host: h.host,
      path: `/${B}/${key}`,
      accessKeyId: h.ak,
      secretAccessKey: h.sk,
      extraHeaders: {
        'content-encoding': 'aws-chunked',
        'x-amz-decoded-content-length': String(declared),
      },
      streaming: {
        marker: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
        framedLength: framed.length,
      },
    });
    return h.raw('PUT', `/${B}/${key}`, headers, framed);
  }

  it('a plain PUT at the limit is accepted and one byte above is refused with EntityTooLarge', async () => {
    const ok = await h.signed('PUT', `/${B}/plain-ok.bin`, {
      body: Buffer.alloc(1000, 1),
    });
    expect(ok.status).toBe(200);
    const big = await h.signed('PUT', `/${B}/plain-big.bin`, {
      body: Buffer.alloc(1001, 1),
    });
    expect(big.status).toBe(400);
    expect(code(big.body)).toBe('EntityTooLarge');
    expect((await h.signed('HEAD', `/${B}/plain-big.bin`)).status).toBe(404);
  });

  it('aws-chunked: the DECODED size is what counts, not the framed size', async () => {
    // 990 data bytes + framing > 1000 on the wire, but the object is within the limit
    const r = await putChunked('chunked-ok.bin', Buffer.alloc(990, 2), 990);
    expect(r.status).toBe(200);
  });

  it('aws-chunked: a declared decoded length above the limit is refused up front', async () => {
    const r = await putChunked(
      'chunked-declared-big.bin',
      Buffer.alloc(1500, 3),
      1500,
    );
    expect(r.status).toBe(400);
    expect(code(r.body)).toBe('EntityTooLarge');
    expect(
      (await h.signed('HEAD', `/${B}/chunked-declared-big.bin`)).status,
    ).toBe(404);
  });

  it('aws-chunked: declaring a SMALL decoded length but streaming more is refused and nothing is stored', async () => {
    const r = await putChunked('chunked-lie.bin', Buffer.alloc(5000, 4), 10);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect((await h.signed('HEAD', `/${B}/chunked-lie.bin`)).status).toBe(404);
  });

  it('after a refusal the server keeps working for the next request', async () => {
    await h.signed('PUT', `/${B}/refused.bin`, { body: Buffer.alloc(2000, 5) });
    const ok = await h.signed('PUT', `/${B}/after-refusal.bin`, {
      body: Buffer.from('fine'),
    });
    expect(ok.status).toBe(200);
  });

  it('multipart is the path for large objects: three parts above the single-PUT limit assemble correctly', async () => {
    const init = await h.signed('POST', `/${B}/big-multipart.bin?uploads`);
    const id = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
    const parts = [
      Buffer.alloc(1200, 6),
      Buffer.alloc(1300, 7),
      Buffer.alloc(900, 8),
    ];
    const etags: string[] = [];
    process.env.S3_MULTIPART_MIN_PART_BYTES = '1';
    for (let i = 0; i < parts.length; i++) {
      const r = await h.signed(
        'PUT',
        `/${B}/big-multipart.bin?partNumber=${i + 1}&uploadId=${id}`,
        {
          body: parts[i],
        },
      );
      expect(r.status).toBe(200);
      etags.push(String(r.headers.etag));
    }
    const xml =
      '<CompleteMultipartUpload>' +
      etags
        .map(
          (e, i) =>
            `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`,
        )
        .join('') +
      '</CompleteMultipartUpload>';
    const done = await h.signed(
      'POST',
      `/${B}/big-multipart.bin?uploadId=${id}`,
      { body: Buffer.from(xml) },
    );
    expect(done.status).toBe(200);
    const got = await h.signed('GET', `/${B}/big-multipart.bin`);
    const expected = Buffer.concat(parts);
    expect(got.body.length).toBe(3400); // above the 1000 byte single-PUT limit
    expect(createHash('sha256').update(got.body).digest('hex')).toBe(
      createHash('sha256').update(expected).digest('hex'),
    );
    delete process.env.S3_MULTIPART_MIN_PART_BYTES;
  });

  it('the multipart part number bound is enforced (1..10000)', async () => {
    const init = await h.signed('POST', `/${B}/bounds.bin?uploads`);
    const id = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
    for (const n of ['0', '10001', '-1', 'abc']) {
      const r = await h.signed(
        'PUT',
        `/${B}/bounds.bin?partNumber=${n}&uploadId=${id}`,
        {
          body: Buffer.from('x'),
        },
      );
      expect(r.status).toBe(400);
    }
  });
});
