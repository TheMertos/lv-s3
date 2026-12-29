import { createHash, createHmac } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { crc32 } from 'zlib';
import { startHarness, type Harness, type Res } from './helpers/s3-harness';
import { Crc32c } from '../src/common/checksums';
import { signS3Request } from './helpers/sigv4-s3-sign';

/**
 * Upload integrity (openspec change upload-integrity) over real HTTP:
 * aws-chunked decoding, Content-MD5 / x-amz-checksum-* / x-amz-content-sha256 verification,
 * multipart ETag md5-N, conditional writes.
 */
const B = 'integrity-bkt';
const md5 = (b: Buffer) => createHash('md5').update(b).digest();
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest();
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const crc32b = (b: Buffer) => u32(crc32(b));
const crc32cb = (b: Buffer) => {
  const c = new Crc32c();
  c.update(b);
  return c.digest();
};
const b64 = (b: Buffer) => b.toString('base64');
const DATA = Buffer.from(
  Array.from({ length: 70_000 }, (_, i) => (i * 31 + 11) & 0xff),
);

async function leftovers(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string) {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.tmp')) out.push(p);
    }
  }
  await walk(root);
  return out;
}

describe('Upload integrity (e2e)', () => {
  let h: Harness;
  const code = (r: Res) => /<Code>([^<]+)<\/Code>/.exec(r.body.toString())?.[1];

  beforeAll(async () => {
    h = await startHarness('integrity');
    await h.createBucket(B);
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const put = (
    key: string,
    body: Buffer,
    headers: Record<string, string> = {},
  ) => h.signed('PUT', `/${B}/${key}`, { body, headers });
  const get = (key: string) => h.signed('GET', `/${B}/${key}`);

  describe('Content-MD5', () => {
    it('accepts the correct digest and returns the md5 ETag', async () => {
      const r = await put('md5/ok.bin', DATA, {
        'Content-MD5': b64(md5(DATA)),
      });
      expect(r.status).toBe(200);
      expect(r.headers.etag).toBe(`"${md5(DATA).toString('hex')}"`);
    });

    it('refuses a wrong digest with BadDigest and stores nothing', async () => {
      const r = await put('md5/bad.bin', DATA, {
        'Content-MD5': b64(md5(Buffer.from('other'))),
      });
      expect(r.status).toBe(400);
      expect(code(r)).toBe('BadDigest');
      expect((await get('md5/bad.bin')).status).toBe(404);
      expect(await leftovers(h.storageRoot)).toEqual([]);
    });

    it('keeps the previous object when an overwrite fails the digest', async () => {
      await put('md5/keep.bin', Buffer.from('first'));
      const r = await put('md5/keep.bin', Buffer.from('second'), {
        'Content-MD5': b64(md5(Buffer.from('nope'))),
      });
      expect(code(r)).toBe('BadDigest');
      expect((await get('md5/keep.bin')).body.toString()).toBe('first');
    });

    it('refuses a malformed digest with InvalidDigest', async () => {
      const r = await put('md5/mal.bin', DATA, {
        'Content-MD5': 'not-base64!!',
      });
      expect(r.status).toBe(400);
      expect(code(r)).toBe('InvalidDigest');
    });
  });

  describe('x-amz-checksum-*', () => {
    const algos: [string, (b: Buffer) => Buffer][] = [
      ['crc32', crc32b],
      ['crc32c', crc32cb],
      ['sha1', sha1],
      ['sha256', sha256],
    ];
    it.each(algos)(
      'accepts a correct %s and returns it with checksum-mode ENABLED',
      async (a, fn) => {
        const key = `ck/${a}.bin`;
        const r = await put(key, DATA, {
          [`x-amz-checksum-${a}`]: b64(fn(DATA)),
        });
        expect(r.status).toBe(200);
        expect(r.headers[`x-amz-checksum-${a}`]).toBe(b64(fn(DATA)));
        const g = await h.signed('GET', `/${B}/${key}`, {
          headers: { 'x-amz-checksum-mode': 'ENABLED' },
        });
        expect(g.status).toBe(200);
        expect(g.headers[`x-amz-checksum-${a}`]).toBe(b64(fn(DATA)));
        const hd = await h.signed('HEAD', `/${B}/${key}`, {
          headers: { 'x-amz-checksum-mode': 'ENABLED' },
        });
        expect(hd.headers[`x-amz-checksum-${a}`]).toBe(b64(fn(DATA)));
      },
    );

    it.each(algos)(
      'refuses a wrong %s with BadDigest and publishes nothing',
      async (a, fn) => {
        const key = `ck/wrong-${a}.bin`;
        const r = await put(key, DATA, {
          [`x-amz-checksum-${a}`]: b64(fn(Buffer.from('different'))),
        });
        expect(r.status).toBe(400);
        expect(code(r)).toBe('BadDigest');
        expect((await get(key)).status).toBe(404);
        expect(await leftovers(h.storageRoot)).toEqual([]);
      },
    );

    it('refuses two different checksums at once with InvalidRequest', async () => {
      const r = await put('ck/two.bin', DATA, {
        'x-amz-checksum-crc32': b64(crc32b(DATA)),
        'x-amz-checksum-sha256': b64(sha256(DATA)),
      });
      expect(r.status).toBe(400);
      expect(code(r)).toBe('InvalidRequest');
    });

    it('does not return a checksum unless checksum-mode is ENABLED', async () => {
      await put('ck/nomode.bin', DATA, {
        'x-amz-checksum-sha256': b64(sha256(DATA)),
      });
      const g = await get('ck/nomode.bin');
      expect(g.headers['x-amz-checksum-sha256']).toBeUndefined();
    });
  });

  describe('x-amz-content-sha256 (signed payload hash)', () => {
    it('refuses a body that does not match the signed hash with XAmzContentSHA256Mismatch', async () => {
      const wrong = Buffer.from(
        'tampered body of the same length????'.padEnd(DATA.length, 'x'),
      );
      const headers = signS3Request({
        method: 'PUT',
        host: h.host,
        path: `/${B}/sha/mismatch.bin`,
        body: DATA,
        accessKeyId: h.ak,
        secretAccessKey: h.sk,
      });
      delete headers.Host;
      delete headers.host;
      const r = await h.raw('PUT', `/${B}/sha/mismatch.bin`, headers, wrong);
      expect(r.status).toBe(400);
      expect(code(r)).toBe('XAmzContentSHA256Mismatch');
      expect((await get('sha/mismatch.bin')).status).toBe(404);
    });
  });

  describe('aws-chunked uploads (what current SDKs send over TLS)', () => {
    /** Signs the request headers for a streaming upload of `framedLength` bytes and returns them with the seed signature. */
    function streamingHeaders(
      p: string,
      mode: string,
      framedLength: number,
      decoded: number,
      extra: Record<string, string> = {},
    ): { headers: Record<string, string>; seed: string; amzDate: string } {
      const headers = signS3Request({
        method: 'PUT',
        host: h.host,
        path: p,
        body: Buffer.alloc(0),
        accessKeyId: h.ak,
        secretAccessKey: h.sk,
        extraHeaders: {
          'Content-Encoding': 'aws-chunked',
          'x-amz-decoded-content-length': String(decoded),
          ...extra,
        },
        streaming: { marker: mode, framedLength },
      });
      delete headers.Host;
      delete headers.host;
      const seed = /Signature=([0-9a-f]{64})/.exec(headers.Authorization)![1];
      const amzDate = headers['X-Amz-Date'] ?? headers['x-amz-date'];
      return { headers, seed, amzDate };
    }

    /** Sends an already framed body with unsigned-trailer streaming headers. */
    function sendFramed(
      key: string,
      mode: string,
      framed: Buffer,
      decoded: number,
      extra: Record<string, string> = {},
    ): Promise<{ res: Res }> {
      const p = `/${B}/${key}`;
      const { headers } = streamingHeaders(
        p,
        mode,
        framed.length,
        decoded,
        extra,
      );
      return h.raw('PUT', p, headers, framed).then((res) => ({ res }));
    }

    function unsignedFrame(
      data: Buffer,
      chunk: number,
      trailer: string,
    ): Buffer {
      const parts: Buffer[] = [];
      for (let i = 0; i < data.length; i += chunk) {
        const d = data.subarray(i, i + chunk);
        parts.push(
          Buffer.from(`${d.length.toString(16)}\r\n`),
          d,
          Buffer.from('\r\n'),
        );
      }
      parts.push(Buffer.from('0\r\n' + trailer + '\r\n'));
      return Buffer.concat(parts);
    }

    it('STREAMING-UNSIGNED-PAYLOAD-TRAILER: stores the decoded bytes and verifies the CRC32 trailer', async () => {
      const framed = unsignedFrame(
        DATA,
        16384,
        `x-amz-checksum-crc32:${b64(crc32b(DATA))}\r\n`,
      );
      const { res } = await sendFramed(
        'chunked/unsigned.bin',
        'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
        framed,
        DATA.length,
        { 'x-amz-trailer': 'x-amz-checksum-crc32' },
      );
      expect(res.status).toBe(200);
      const g = await get('chunked/unsigned.bin');
      expect(g.body.equals(DATA)).toBe(true);
      expect(g.headers['content-length']).toBe(String(DATA.length));
      expect(g.headers['content-encoding']).toBeUndefined();
    });

    it('the stored object never carries Content-Encoding: aws-chunked', async () => {
      const framed = unsignedFrame(
        DATA,
        20000,
        `x-amz-checksum-crc32:${b64(crc32b(DATA))}\r\n`,
      );
      const { res } = await sendFramed(
        'chunked/enc.bin',
        'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
        framed,
        DATA.length,
        {
          'x-amz-trailer': 'x-amz-checksum-crc32',
          'Content-Encoding': 'aws-chunked, gzip',
        },
      );
      expect(res.status).toBe(200);
      const g = await get('chunked/enc.bin');
      expect(String(g.headers['content-encoding'] ?? '')).not.toContain(
        'aws-chunked',
      );
      expect(
        (await h.signed('HEAD', `/${B}/chunked/enc.bin`)).headers[
          'content-encoding'
        ] ?? '',
      ).not.toContain('aws-chunked');
    });

    it('a wrong CRC32 trailer is BadDigest and publishes nothing', async () => {
      const framed = unsignedFrame(
        DATA,
        16384,
        `x-amz-checksum-crc32:${b64(crc32b(Buffer.from('x')))}\r\n`,
      );
      const { res } = await sendFramed(
        'chunked/badcrc.bin',
        'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
        framed,
        DATA.length,
        { 'x-amz-trailer': 'x-amz-checksum-crc32' },
      );
      expect(res.status).toBe(400);
      expect(code(res)).toBe('BadDigest');
      expect((await get('chunked/badcrc.bin')).status).toBe(404);
      expect(await leftovers(h.storageRoot)).toEqual([]);
    });

    it('a body shorter than x-amz-decoded-content-length is IncompleteBody', async () => {
      const framed = unsignedFrame(
        DATA.subarray(0, 1000),
        500,
        `x-amz-checksum-crc32:${b64(crc32b(DATA.subarray(0, 1000)))}\r\n`,
      );
      const { res } = await sendFramed(
        'chunked/short.bin',
        'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
        framed,
        2000,
        { 'x-amz-trailer': 'x-amz-checksum-crc32' },
      );
      expect(res.status).toBe(400);
      expect(code(res)).toBe('IncompleteBody');
      expect((await get('chunked/short.bin')).status).toBe(404);
    });

    function buildSigned(
      data: Buffer,
      chunk: number,
      seed: string,
      amzDate: string,
      trailer?: string,
      tamper = false,
    ): Buffer {
      const dateStamp = amzDate.slice(0, 8);
      const kSigning = ['us-east-1', 's3', 'aws4_request'].reduce(
        (k, s) => createHmac('sha256', k).update(s).digest(),
        createHmac('sha256', 'AWS4' + h.sk)
          .update(dateStamp)
          .digest(),
      );
      const scope = `${dateStamp}/us-east-1/s3/aws4_request`;
      const hex = (b: Buffer | string) =>
        createHash('sha256').update(b).digest('hex');
      const sign = (s: string) =>
        createHmac('sha256', kSigning).update(s).digest('hex');
      const parts: Buffer[] = [];
      let prev = seed;
      for (let i = 0; i < data.length; i += chunk) {
        const d = data.subarray(i, i + chunk);
        const sig = sign(
          [
            'AWS4-HMAC-SHA256-PAYLOAD',
            amzDate,
            scope,
            prev,
            hex(''),
            hex(d),
          ].join('\n'),
        );
        const wire =
          tamper && i === 0
            ? Buffer.concat([Buffer.from([d[0] ^ 1]), d.subarray(1)])
            : d;
        parts.push(
          Buffer.from(`${d.length.toString(16)};chunk-signature=${sig}\r\n`),
          wire,
          Buffer.from('\r\n'),
        );
        prev = sig;
      }
      const last = sign(
        [
          'AWS4-HMAC-SHA256-PAYLOAD',
          amzDate,
          scope,
          prev,
          hex(''),
          hex(''),
        ].join('\n'),
      );
      parts.push(Buffer.from(`0;chunk-signature=${last}\r\n`));
      if (trailer) {
        const ts = sign(
          [
            'AWS4-HMAC-SHA256-TRAILER',
            amzDate,
            scope,
            last,
            hex(trailer.replace(/\r\n/g, '\n')),
          ].join('\n'),
        );
        parts.push(Buffer.from(trailer + `x-amz-trailer-signature:${ts}\r\n`));
      }
      parts.push(Buffer.from('\r\n'));
      return Buffer.concat(parts);
    }
    /** Builds the signed chunk chain first (its length goes into the signed headers), then signs the request. */
    async function sendSigned(
      key: string,
      withTrailer: boolean,
      opts: { tamper?: boolean; badTrailerSig?: boolean } = {},
    ) {
      const p = `/${B}/${key}`;
      const mode = withTrailer
        ? 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER'
        : 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD';
      const extra: Record<string, string> = withTrailer
        ? { 'x-amz-trailer': 'x-amz-checksum-crc32' }
        : {};
      const trailer = withTrailer
        ? `x-amz-checksum-crc32:${b64(crc32b(DATA))}\r\n`
        : undefined;
      // The framed length is fixed by the payload size, not by the signatures (all 64 hex chars), so a
      // first pass with a dummy seed gives the final length; the second pass uses the real seed.
      const dummy = buildSigned(
        DATA,
        30000,
        '0'.repeat(64),
        '20000101T000000Z',
        trailer,
        false,
      );
      const first = streamingHeaders(p, mode, dummy.length, DATA.length, extra);
      let framed = buildSigned(
        DATA,
        30000,
        first.seed,
        first.amzDate,
        trailer,
        opts.tamper,
      );
      if (opts.badTrailerSig) {
        // Flip the first hex digit to a DIFFERENT one. Replacing it with a fixed '0' left the signature valid
        // in 1 of 16 runs (when the real digit already was '0'), which made this test flaky.
        framed = Buffer.from(
          framed
            .toString('latin1')
            .replace(
              /(x-amz-trailer-signature:)([0-9a-f])/,
              (_m, head: string, d: string) => head + (d === '0' ? '1' : '0'),
            ),
          'latin1',
        );
      }
      expect(framed.length).toBe(dummy.length);
      return h.raw('PUT', p, first.headers, framed);
    }

    it('STREAMING-AWS4-HMAC-SHA256-PAYLOAD: verifies the chunk signature chain and stores the bytes', async () => {
      const r = await sendSigned('chunked/signed.bin', false);
      expect(r.status).toBe(200);
      expect((await get('chunked/signed.bin')).body.equals(DATA)).toBe(true);
    });

    it('a tampered signed chunk is SignatureDoesNotMatch and nothing is stored', async () => {
      const r = await sendSigned('chunked/signed-tamper.bin', false, {
        tamper: true,
      });
      expect(r.status).toBe(403);
      expect(code(r)).toBe('SignatureDoesNotMatch');
      expect((await get('chunked/signed-tamper.bin')).status).toBe(404);
      expect(await leftovers(h.storageRoot)).toEqual([]);
    });

    it('STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER: verifies chunks, trailer signature and CRC32', async () => {
      const r = await sendSigned('chunked/signed-trailer.bin', true);
      expect(r.status).toBe(200);
      expect((await get('chunked/signed-trailer.bin')).body.equals(DATA)).toBe(
        true,
      );
    });

    it('a bad trailer signature is SignatureDoesNotMatch', async () => {
      const r = await sendSigned('chunked/signed-trailer-bad.bin', true, {
        badTrailerSig: true,
      });
      expect(r.status).toBe(403);
      expect(code(r)).toBe('SignatureDoesNotMatch');
      expect((await get('chunked/signed-trailer-bad.bin')).status).toBe(404);
    });

    it('signed chunk signatures cannot be claimed on a presigned request (no seed signature to chain from)', async () => {
      // A presigned URL carries its signature in the query; there is no Authorization header whose
      // signature could seed the chunk chain. The server must refuse instead of skipping verification.
      const { presignPutQuery } = await import('./helpers/sigv4-s3-sign');
      const p = `/${B}/chunked/presigned-streaming.bin`;
      const q = presignPutQuery({
        host: h.host,
        path: p,
        accessKeyId: h.ak,
        secretAccessKey: h.sk,
      });
      const framed = Buffer.from('5\r\nhello\r\n0\r\n\r\n');
      const r = await h.raw(
        'PUT',
        `${p}?${q}`,
        {
          Host: h.host,
          'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
          'x-amz-decoded-content-length': '5',
          'Content-Encoding': 'aws-chunked',
          'Content-Length': String(framed.length),
        },
        framed,
      );
      expect(r.status).toBe(400);
      expect(code(r)).toBe('InvalidRequest');
      expect((await get('chunked/presigned-streaming.bin')).status).toBe(404);
    });

    it('UploadPart accepts aws-chunked bodies too', async () => {
      const init = await h.signed('POST', `/${B}/chunked/mp.bin?uploads`);
      const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
      const framed = unsignedFrame(
        DATA,
        20000,
        `x-amz-checksum-crc32:${b64(crc32b(DATA))}\r\n`,
      );
      const p = `/${B}/chunked/mp.bin?partNumber=1&uploadId=${uploadId}`;
      const { headers } = streamingHeaders(
        p,
        'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
        framed.length,
        DATA.length,
        { 'x-amz-trailer': 'x-amz-checksum-crc32' },
      );
      const r = await h.raw('PUT', p, headers, framed);
      expect(r.status).toBe(200);
      expect(r.headers.etag).toBe(`"${md5(DATA).toString('hex')}"`);
    });
  });

  describe('multipart ETag and part checksums', () => {
    async function multipart(
      key: string,
      parts: Buffer[],
      partHeaders: (b: Buffer) => Record<string, string> = () => ({}),
    ) {
      const init = await h.signed('POST', `/${B}/${key}?uploads`);
      const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
      const etags: string[] = [];
      for (let i = 0; i < parts.length; i++) {
        const r = await h.signed(
          'PUT',
          `/${B}/${key}?partNumber=${i + 1}&uploadId=${uploadId}`,
          { body: parts[i], headers: partHeaders(parts[i]) },
        );
        expect(r.status).toBe(200);
        etags.push(r.headers.etag as string);
      }
      return { uploadId, etags };
    }
    const completeXml = (etags: string[], extra = '') =>
      `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag>${extra}</Part>`).join('')}</CompleteMultipartUpload>`;

    const P1 = Buffer.alloc(9_000, 1);
    const P2 = Buffer.alloc(9_000, 2);
    const P3 = Buffer.alloc(4_000, 3);

    it('completed ETag is md5(concat part md5s)-N, identical on Complete, HEAD and listing', async () => {
      const { uploadId, etags } = await multipart('mp/etag.bin', [P1, P2, P3]);
      const c = await h.signed(
        'POST',
        `/${B}/mp/etag.bin?uploadId=${uploadId}`,
        { body: Buffer.from(completeXml(etags)) },
      );
      expect(c.status).toBe(200);
      const expected =
        createHash('md5')
          .update(Buffer.concat([md5(P1), md5(P2), md5(P3)]))
          .digest('hex') + '-3';
      expect(c.body.toString()).toContain(
        `&quot;${expected}&quot;`.replace(/&quot;/g, '"'),
      );
      const head = await h.signed('HEAD', `/${B}/mp/etag.bin`);
      expect(head.headers.etag).toBe(`"${expected}"`);
      const list = await h.signed('GET', `/${B}?list-type=2&prefix=mp/etag`);
      expect(list.body.toString()).toContain(`${expected}`);
      expect(
        (await get('mp/etag.bin')).body.equals(Buffer.concat([P1, P2, P3])),
      ).toBe(true);
    });

    it('CompleteMultipartUpload with a wrong part ETag is InvalidPart and the upload stays open', async () => {
      const { uploadId, etags } = await multipart('mp/invalid.bin', [P1, P2]);
      const wrong = [etags[0], '"' + 'f'.repeat(32) + '"'];
      const c = await h.signed(
        'POST',
        `/${B}/mp/invalid.bin?uploadId=${uploadId}`,
        { body: Buffer.from(completeXml(wrong)) },
      );
      expect(c.status).toBe(400);
      expect(code(c)).toBe('InvalidPart');
      const again = await h.signed(
        'POST',
        `/${B}/mp/invalid.bin?uploadId=${uploadId}`,
        { body: Buffer.from(completeXml(etags)) },
      );
      expect(again.status).toBe(200);
    });

    it('a part with a wrong checksum is BadDigest; ListParts returns the stored part checksum', async () => {
      const init = await h.signed('POST', `/${B}/mp/ck.bin?uploads`);
      const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
      const bad = await h.signed(
        'PUT',
        `/${B}/mp/ck.bin?partNumber=1&uploadId=${uploadId}`,
        { body: P1, headers: { 'x-amz-checksum-sha256': b64(sha256(P2)) } },
      );
      expect(bad.status).toBe(400);
      expect(code(bad)).toBe('BadDigest');
      const ok = await h.signed(
        'PUT',
        `/${B}/mp/ck.bin?partNumber=1&uploadId=${uploadId}`,
        { body: P1, headers: { 'x-amz-checksum-sha256': b64(sha256(P1)) } },
      );
      expect(ok.status).toBe(200);
      expect(ok.headers['x-amz-checksum-sha256']).toBe(b64(sha256(P1)));
      const lp = await h.signed('GET', `/${B}/mp/ck.bin?uploadId=${uploadId}`);
      expect(lp.body.toString()).toContain(
        `<ChecksumSHA256>${b64(sha256(P1))}</ChecksumSHA256>`,
      );
    });

    it('a one-part multipart upload reports md5(part md5)-1 like Amazon S3', async () => {
      const { uploadId, etags } = await multipart('mp/onepart.bin', [P1]);
      const c = await h.signed(
        'POST',
        `/${B}/mp/onepart.bin?uploadId=${uploadId}`,
        {
          body: Buffer.from(completeXml(etags)),
        },
      );
      expect(c.status).toBe(200);
      const expected = `${createHash('md5').update(md5(P1)).digest('hex')}-1`;
      const head = await h.signed('HEAD', `/${B}/mp/onepart.bin`);
      expect(head.headers.etag).toBe(`"${expected}"`);
    });

    it('a plain single PutObject keeps the plain md5 ETag (no -N)', async () => {
      const r = await put('mp/single.bin', P1);
      expect(r.headers.etag).toBe(`"${md5(P1).toString('hex')}"`);
    });

    it('overwriting a multipart object with a plain PUT drops the stored md5-N ETag', async () => {
      const { uploadId, etags } = await multipart('mp/over.bin', [P1, P2]);
      await h.signed('POST', `/${B}/mp/over.bin?uploadId=${uploadId}`, {
        body: Buffer.from(completeXml(etags)),
      });
      await put('mp/over.bin', P3);
      const head = await h.signed('HEAD', `/${B}/mp/over.bin`);
      expect(head.headers.etag).toBe(`"${md5(P3).toString('hex')}"`);
    });
  });

  describe('conditional writes', () => {
    it('If-None-Match: * creates a missing key', async () => {
      const r = await put('cond/new.txt', Buffer.from('a'), {
        'If-None-Match': '*',
      });
      expect(r.status).toBe(200);
    });

    it('If-None-Match: * on an existing key is 412 and the object is untouched', async () => {
      await put('cond/exist.txt', Buffer.from('original'));
      const r = await put('cond/exist.txt', Buffer.from('replacement'), {
        'If-None-Match': '*',
      });
      expect(r.status).toBe(412);
      expect(code(r)).toBe('PreconditionFailed');
      expect((await get('cond/exist.txt')).body.toString()).toBe('original');
      expect(await leftovers(h.storageRoot)).toEqual([]);
    });

    it('If-Match with the current ETag replaces; a stale ETag is 412; a missing key is 404', async () => {
      const first = await put('cond/m.txt', Buffer.from('v1'));
      const etag = first.headers.etag as string;
      const ok = await put('cond/m.txt', Buffer.from('v2'), {
        'If-Match': etag,
      });
      expect(ok.status).toBe(200);
      const stale = await put('cond/m.txt', Buffer.from('v3'), {
        'If-Match': etag,
      });
      expect(stale.status).toBe(412);
      expect((await get('cond/m.txt')).body.toString()).toBe('v2');
      const missing = await put('cond/nokey.txt', Buffer.from('x'), {
        'If-Match': etag,
      });
      expect(missing.status).toBe(404);
      expect(code(missing)).toBe('NoSuchKey');
    });

    it('two concurrent creators with If-None-Match: * - exactly one wins', async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          put(
            'cond/race.txt',
            Buffer.from(`writer-${i}`.padEnd(200_000, 'x')),
            { 'If-None-Match': '*' },
          ),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 412 || s === 409)).toHaveLength(5);
      expect(await leftovers(h.storageRoot)).toEqual([]);
    });

    it('CompleteMultipartUpload honours If-None-Match: *', async () => {
      await put('cond/mp.bin', Buffer.from('already here'));
      const init = await h.signed('POST', `/${B}/cond/mp.bin?uploads`);
      const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
      const part = await h.signed(
        'PUT',
        `/${B}/cond/mp.bin?partNumber=1&uploadId=${uploadId}`,
        { body: Buffer.alloc(5000, 7) },
      );
      const body = Buffer.from(
        `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${part.headers.etag}</ETag></Part></CompleteMultipartUpload>`,
      );
      const c = await h.signed(
        'POST',
        `/${B}/cond/mp.bin?uploadId=${uploadId}`,
        { body, headers: { 'If-None-Match': '*' } },
      );
      expect(c.status).toBe(412);
      expect((await get('cond/mp.bin')).body.toString()).toBe('already here');
    });
  });
});
