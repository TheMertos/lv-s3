import { createHash } from 'crypto';
import * as request from 'supertest';
import { signS3Request } from './helpers/sigv4-s3-sign';
import { startHarness, type Harness, type Res } from './helpers/s3-harness';

/**
 * object-metadata change over real HTTP: user metadata, representation headers, CopyObject,
 * UploadPartCopy, per-bucket inline flag.
 */
const B = 'meta-bkt';
const B2 = 'meta-bkt2';
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
const DATA = Buffer.from(
  Array.from({ length: 30_000 }, (_, i) => (i * 7 + 3) & 0xff),
);

describe('Object metadata, CopyObject, active-content policy (e2e)', () => {
  let h: Harness;
  const code = (r: Res) => /<Code>([^<]+)<\/Code>/.exec(r.body.toString())?.[1];

  beforeAll(async () => {
    h = await startHarness('metadata');
    await h.createBucket(B);
    await h.createBucket(B2);
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const encKey = (k: string) => k.split('/').map(encodeURIComponent).join('/');
  const put = (
    bucket: string,
    key: string,
    body: Buffer,
    headers: Record<string, string> = {},
  ) => h.signed('PUT', `/${bucket}/${encKey(key)}`, { body, headers });
  const head = (bucket: string, key: string) =>
    h.signed('HEAD', `/${bucket}/${key}`);
  const get = (
    bucket: string,
    key: string,
    headers: Record<string, string> = {},
  ) => h.signed('GET', `/${bucket}/${key}`, { headers });

  describe('user metadata and representation headers', () => {
    it('stores x-amz-meta-* and returns it on GET and HEAD with lower-case names', async () => {
      await put(B, 'm/a.bin', DATA, {
        'x-amz-meta-Owner': 'mert',
        'x-amz-meta-ticket': '42',
      });
      for (const r of [await head(B, 'm/a.bin'), await get(B, 'm/a.bin')]) {
        expect(r.status).toBe(200);
        expect(r.headers['x-amz-meta-owner']).toBe('mert');
        expect(r.headers['x-amz-meta-ticket']).toBe('42');
      }
    });

    it('an overwrite without metadata clears the old metadata', async () => {
      await put(B, 'm/over.bin', DATA, { 'x-amz-meta-a': '1' });
      await put(B, 'm/over.bin', DATA);
      expect(
        (await head(B, 'm/over.bin')).headers['x-amz-meta-a'],
      ).toBeUndefined();
    });

    it('refuses more than 2048 bytes of metadata with MetadataTooLarge and stores nothing', async () => {
      const r = await put(B, 'm/big.bin', DATA, {
        'x-amz-meta-big': 'v'.repeat(2100),
      });
      expect(r.status).toBe(400);
      expect(code(r)).toBe('MetadataTooLarge');
      expect((await head(B, 'm/big.bin')).status).toBe(404);
    });

    it('stores and returns Content-Encoding, Content-Language and Expires', async () => {
      await put(B, 'm/rep.txt', Buffer.from('hello'), {
        'Content-Type': 'text/plain',
        'Content-Encoding': 'gzip',
        'Content-Language': 'de',
        Expires: 'Wed, 21 Oct 2026 07:28:00 GMT',
      });
      const r = await head(B, 'm/rep.txt');
      expect(r.headers['content-encoding']).toBe('gzip');
      expect(r.headers['content-language']).toBe('de');
      expect(r.headers['expires']).toBe('Wed, 21 Oct 2026 07:28:00 GMT');
    });

    it('drops an invalid Expires and never stores aws-chunked as Content-Encoding', async () => {
      await put(B, 'm/bad.txt', Buffer.from('hello'), {
        Expires: 'garbage',
        'Content-Encoding': 'aws-chunked',
      });
      const r = await head(B, 'm/bad.txt');
      expect(r.headers['expires']).toBeUndefined();
      expect(r.headers['content-encoding']).toBeUndefined();
    });

    it('multipart: metadata given at CreateMultipartUpload is on the completed object', async () => {
      const init = await h.signed('POST', `/${B}/m/mp.bin?uploads`, {
        headers: { 'x-amz-meta-origin': 'multipart', 'Content-Language': 'fr' },
      });
      const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
      const part = await h.signed(
        'PUT',
        `/${B}/m/mp.bin?partNumber=1&uploadId=${uploadId}`,
        { body: DATA },
      );
      const done = await h.signed(
        'POST',
        `/${B}/m/mp.bin?uploadId=${uploadId}`,
        {
          body: Buffer.from(
            `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${part.headers.etag}</ETag></Part></CompleteMultipartUpload>`,
          ),
        },
      );
      expect(done.status).toBe(200);
      const r = await head(B, 'm/mp.bin');
      expect(r.headers['x-amz-meta-origin']).toBe('multipart');
      expect(r.headers['content-language']).toBe('fr');
    });

    it('response-content-language / response-expires only apply to signed requests', async () => {
      await h.createBucket('meta-pub', { publicRead: true });
      await put('meta-pub', 'x.txt', Buffer.from('x'), {
        'Content-Type': 'text/plain',
      });
      const anon = await h.raw(
        'GET',
        '/meta-pub/x.txt?response-content-language=fr',
      );
      expect(anon.headers['content-language']).toBeUndefined();
      const signedRes = await h.presignedAt('GET', '/meta-pub/x.txt', {
        style: 'boto3',
        extra: { 'response-content-language': 'fr' },
      });
      expect(signedRes.headers['content-language']).toBe('fr');
    });
  });

  describe('CopyObject', () => {
    it('copies bytes within a bucket and keeps the source', async () => {
      await put(B, 'c/src.bin', DATA, {
        'x-amz-meta-owner': 'mert',
        'Content-Type': 'application/pdf',
      });
      const r = await h.signed('PUT', `/${B}/c/dst.bin`, {
        headers: { 'x-amz-copy-source': `/${B}/c/src.bin` },
      });
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<CopyObjectResult');
      expect(r.body.toString()).toContain(md5(DATA));
      expect((await get(B, 'c/dst.bin')).body.equals(DATA)).toBe(true);
      expect((await get(B, 'c/src.bin')).body.equals(DATA)).toBe(true);
    });

    it('default directive COPY carries type and user metadata over', async () => {
      const r = await head(B, 'c/dst.bin');
      expect(r.headers['content-type']).toBe('application/pdf');
      expect(r.headers['x-amz-meta-owner']).toBe('mert');
    });

    it('directive REPLACE takes metadata from the request only', async () => {
      await h.signed('PUT', `/${B}/c/rep.bin`, {
        headers: {
          'x-amz-copy-source': `/${B}/c/src.bin`,
          'x-amz-metadata-directive': 'REPLACE',
          'Content-Type': 'text/plain',
          'x-amz-meta-new': 'yes',
        },
      });
      const r = await head(B, 'c/rep.bin');
      expect(r.headers['content-type']).toContain('text/plain');
      expect(r.headers['x-amz-meta-new']).toBe('yes');
      expect(r.headers['x-amz-meta-owner']).toBeUndefined();
    });

    it('copies across buckets', async () => {
      const r = await h.signed('PUT', `/${B2}/copied.bin`, {
        headers: { 'x-amz-copy-source': `/${B}/c/src.bin` },
      });
      expect(r.status).toBe(200);
      expect((await get(B2, 'copied.bin')).body.equals(DATA)).toBe(true);
    });

    it('accepts a URL-encoded copy source with unicode and spaces', async () => {
      await put(B, 'c/ünï cödé.txt', Buffer.from('uni'));
      const r = await h.signed('PUT', `/${B}/${encKey('c/dest uni.txt')}`, {
        headers: { 'x-amz-copy-source': `/${B}/${encKey('c/ünï cödé.txt')}` },
      });
      expect(r.status).toBe(200);
      expect((await get(B, encKey('c/dest uni.txt'))).body.toString()).toBe(
        'uni',
      );
    });

    it('a missing source is NoSuchKey and creates nothing', async () => {
      const r = await h.signed('PUT', `/${B}/c/none.bin`, {
        headers: { 'x-amz-copy-source': `/${B}/c/does-not-exist` },
      });
      expect(r.status).toBe(404);
      expect(code(r)).toBe('NoSuchKey');
      expect((await head(B, 'c/none.bin')).status).toBe(404);
    });

    it('a missing source bucket is NoSuchBucket', async () => {
      const r = await h.signed('PUT', `/${B}/c/x.bin`, {
        headers: { 'x-amz-copy-source': `/no-such-bucket/k` },
      });
      expect(r.status).toBe(404);
      expect(code(r)).toBe('NoSuchBucket');
    });

    it('copy onto itself without REPLACE is InvalidRequest', async () => {
      const r = await h.signed('PUT', `/${B}/c/src.bin`, {
        headers: { 'x-amz-copy-source': `/${B}/c/src.bin` },
      });
      expect(r.status).toBe(400);
      expect(code(r)).toBe('InvalidRequest');
    });

    it('copy onto itself WITH REPLACE succeeds and replaces the metadata (the way to edit metadata)', async () => {
      const r = await h.signed('PUT', `/${B}/c/self.bin`, { body: DATA });
      expect(r.status).toBe(200);
      const c = await h.signed('PUT', `/${B}/c/self.bin`, {
        headers: {
          'x-amz-copy-source': `/${B}/c/self.bin`,
          'x-amz-metadata-directive': 'REPLACE',
          'x-amz-meta-edited': '1',
        },
      });
      expect(c.status).toBe(200);
      expect((await head(B, 'c/self.bin')).headers['x-amz-meta-edited']).toBe(
        '1',
      );
      expect((await get(B, 'c/self.bin')).body.equals(DATA)).toBe(true);
    });

    it('source preconditions: x-amz-copy-source-if-match with a wrong ETag is 412', async () => {
      const r = await h.signed('PUT', `/${B}/c/pre.bin`, {
        headers: {
          'x-amz-copy-source': `/${B}/c/src.bin`,
          'x-amz-copy-source-if-match': '"00000000000000000000000000000000"',
        },
      });
      expect(r.status).toBe(412);
      expect((await head(B, 'c/pre.bin')).status).toBe(404);
    });

    it('x-amz-copy-source-if-none-match with the current ETag is 412', async () => {
      const r = await h.signed('PUT', `/${B}/c/pre2.bin`, {
        headers: {
          'x-amz-copy-source': `/${B}/c/src.bin`,
          'x-amz-copy-source-if-none-match': `"${md5(DATA)}"`,
        },
      });
      expect(r.status).toBe(412);
    });

    it('a versionId on the copy source is refused (no versioning)', async () => {
      const r = await h.signed('PUT', `/${B}/c/v.bin`, {
        headers: { 'x-amz-copy-source': `/${B}/c/src.bin?versionId=abc` },
      });
      expect(r.status).toBe(501);
    });

    it('copy honours If-None-Match: * on the destination', async () => {
      const r = await h.signed('PUT', `/${B}/c/dst.bin`, {
        headers: {
          'x-amz-copy-source': `/${B}/c/src.bin`,
          'If-None-Match': '*',
        },
      });
      expect(r.status).toBe(412);
    });

    it('a copy of a multipart object keeps its bytes and gets the MD5 ETag of the new file', async () => {
      const r = await h.signed('PUT', `/${B}/c/mpcopy.bin`, {
        headers: { 'x-amz-copy-source': `/${B}/m/mp.bin` },
      });
      expect(r.status).toBe(200);
      expect((await get(B, 'c/mpcopy.bin')).body.equals(DATA)).toBe(true);
      expect((await head(B, 'c/mpcopy.bin')).headers.etag).toBe(
        `"${md5(DATA)}"`,
      );
    });
  });

  describe('CopyObject authorisation (service account with a policy)', () => {
    it('a service account that can write bucket B2 but not read bucket B cannot copy B/x into B2', async () => {
      const created = await request(h.adminApp.getHttpServer())
        .post('/service-accounts')
        .set('Authorization', `Bearer ${h.jwt}`)
        .send({ label: 'copy-test', allowedBuckets: [B2] })
        .expect(201);
      const ak2 = (created.body.accessKey ??
        created.body.accessKeyId) as string;
      const sk2 = (created.body.secretKey ??
        created.body.secretAccessKey) as string;
      expect(ak2 && sk2).toBeTruthy();
      const p = `/${B2}/stolen.bin`;
      const headers = signS3Request({
        method: 'PUT',
        host: h.host,
        path: p,
        body: Buffer.alloc(0),
        accessKeyId: ak2,
        secretAccessKey: sk2,
        extraHeaders: { 'x-amz-copy-source': `/${B}/c/src.bin` },
      });
      delete headers.Host;
      delete headers.host;
      const r = await h.raw('PUT', p, headers);
      expect(r.status).toBe(403);
      expect(code(r)).toBe('AccessDenied');
      expect((await head(B2, 'stolen.bin')).status).toBe(404);
      const accounts = await request(h.adminApp.getHttpServer())
        .get('/service-accounts')
        .set('Authorization', `Bearer ${h.jwt}`);
      const mine = (accounts.body as { id: number; label: string }[]).find(
        (a) => a.label === 'copy-test',
      );
      await request(h.adminApp.getHttpServer())
        .delete(`/service-accounts/${mine!.id}`)
        .set('Authorization', `Bearer ${h.jwt}`)
        .expect(200);
    });
  });

  describe('UploadPartCopy', () => {
    async function init(key: string) {
      const r = await h.signed('POST', `/${B}/${key}?uploads`);
      return /<UploadId>([^<]+)</.exec(r.body.toString())![1];
    }
    const complete = (key: string, uploadId: string, etags: string[]) =>
      h.signed('POST', `/${B}/${key}?uploadId=${uploadId}`, {
        body: Buffer.from(
          `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join('')}</CompleteMultipartUpload>`,
        ),
      });

    it('copies a whole source as a part', async () => {
      const uploadId = await init('u/whole.bin');
      const r = await h.signed(
        'PUT',
        `/${B}/u/whole.bin?partNumber=1&uploadId=${uploadId}`,
        { headers: { 'x-amz-copy-source': `/${B}/c/src.bin` } },
      );
      expect(r.status).toBe(200);
      expect(r.body.toString()).toContain('<CopyPartResult');
      const etag = /<ETag>([^<]+)<\/ETag>/
        .exec(r.body.toString())![1]
        .replace(/&quot;/g, '"');
      expect((await complete('u/whole.bin', uploadId, [etag])).status).toBe(
        200,
      );
      expect((await get(B, 'u/whole.bin')).body.equals(DATA)).toBe(true);
    });

    it('copies a byte range with x-amz-copy-source-range', async () => {
      const uploadId = await init('u/range.bin');
      const r1 = await h.signed(
        'PUT',
        `/${B}/u/range.bin?partNumber=1&uploadId=${uploadId}`,
        {
          headers: {
            'x-amz-copy-source': `/${B}/c/src.bin`,
            'x-amz-copy-source-range': 'bytes=0-9999',
          },
        },
      );
      const r2 = await h.signed(
        'PUT',
        `/${B}/u/range.bin?partNumber=2&uploadId=${uploadId}`,
        {
          headers: {
            'x-amz-copy-source': `/${B}/c/src.bin`,
            'x-amz-copy-source-range': 'bytes=10000-29999',
          },
        },
      );
      const et = (r: Res) =>
        /<ETag>([^<]+)<\/ETag>/
          .exec(r.body.toString())![1]
          .replace(/&quot;/g, '"');
      expect(
        (await complete('u/range.bin', uploadId, [et(r1), et(r2)])).status,
      ).toBe(200);
      expect((await get(B, 'u/range.bin')).body.equals(DATA)).toBe(true);
    });

    it('an out-of-range copy source range is InvalidRequest', async () => {
      const uploadId = await init('u/badrange.bin');
      const r = await h.signed(
        'PUT',
        `/${B}/u/badrange.bin?partNumber=1&uploadId=${uploadId}`,
        {
          headers: {
            'x-amz-copy-source': `/${B}/c/src.bin`,
            'x-amz-copy-source-range': 'bytes=0-99999999',
          },
        },
      );
      expect(r.status).toBe(400);
    });
  });

  describe('per-bucket active content policy', () => {
    const html = Buffer.from('<html><script>alert(1)</script></html>');

    it('serves HTML as attachment with a sandbox CSP by default', async () => {
      await put(B, 'site/index.html', html, { 'Content-Type': 'text/html' });
      const r = await get(B, 'site/index.html');
      expect(r.headers['content-disposition']).toMatch(/^attachment/);
      expect(r.headers['content-security-policy']).toContain('sandbox');
    });

    it('a bucket with allowActiveContentInline serves HTML inline, another bucket still does not', async () => {
      await request(h.adminApp.getHttpServer())
        .put(`/buckets/${B2}/active-content`)
        .set('Authorization', `Bearer ${h.jwt}`)
        .send({ allowInline: true })
        .expect(200);
      await put(B2, 'site/index.html', html, { 'Content-Type': 'text/html' });
      const inline = await get(B2, 'site/index.html');
      expect(inline.headers['content-disposition'] ?? 'inline').not.toMatch(
        /^attachment/,
      );
      expect(inline.headers['content-security-policy']).toBeUndefined();
      const other = await get(B, 'site/index.html');
      expect(other.headers['content-disposition']).toMatch(/^attachment/);
    });

    it('the flag is persisted in the bucket meta file and survives a read of the bucket', async () => {
      const r = await request(h.adminApp.getHttpServer())
        .get(`/buckets`)
        .set('Authorization', `Bearer ${h.jwt}`)
        .expect(200);
      const b2 = (
        r.body as { name: string; allowActiveContentInline?: boolean }[]
      ).find((b) => b.name === B2);
      expect(b2?.allowActiveContentInline).toBe(true);
    });
  });
});
