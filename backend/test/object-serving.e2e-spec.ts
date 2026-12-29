import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import * as request from 'supertest';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import * as http from 'http';
import { createHash } from 'crypto';
import { AdminAppModule } from '../src/admin-app.module';
import { S3AppModule } from '../src/s3-app.module';
import { StorageService } from '../src/modules/storage/storage.service';
import { s3CorsOptionsDelegate } from '../src/modules/s3-api/s3-cors';
import { presignQuery, signS3Request } from './helpers/sigv4-s3-sign';

/**
 * Object serving behaviour over real HTTP: Content-Type, Content-Disposition, Range,
 * ETag, conditional requests, presigned response-* overrides, safe serving of active content.
 */
const ROOT = path.join(os.tmpdir(), 'lv-s3-e2e-objects-storage');
const DB = path.join(os.tmpdir(), 'lv-s3-e2e-objects.sqlite');
const USER = 'admin';
const PASS = 'E2eObjectServingPassw0rd!';
const PRIV = 'objs-private';
const PUB = 'objs-public';

type Res = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

const PDF = Buffer.concat([
  Buffer.from('%PDF-1.4\n'),
  Buffer.from(Array.from({ length: 3000 }, (_, i) => 65 + (i % 26))),
  Buffer.from('\n%%EOF\n'),
]);
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');

describe('Object serving (e2e)', () => {
  let adminApp: INestApplication;
  let s3App: INestApplication;
  let jwt: string;
  let ak: string;
  let sk: string;
  let host: string;
  let port: number;

  function raw(
    method: string,
    p: string,
    headers: Record<string, string> = {},
    body?: Buffer,
  ): Promise<Res> {
    return new Promise((resolve, reject) => {
      const r = http.request(
        { hostname: '127.0.0.1', port, path: p, method, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
        },
      );
      r.on('error', reject);
      if (body?.length) r.write(body);
      r.end();
    });
  }

  function signed(
    method: 'GET' | 'PUT' | 'HEAD' | 'POST' | 'DELETE',
    p: string,
    opts: {
      body?: Buffer;
      contentType?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Res> {
    const body = opts.body ?? Buffer.alloc(0);
    const h = signS3Request({
      method,
      host,
      path: p,
      body,
      accessKeyId: ak,
      secretAccessKey: sk,
      contentType: opts.contentType,
      extraHeaders: opts.headers,
    });
    delete h.Host;
    delete h.host;
    return raw(method, p, h, body);
  }

  const put = (
    bucket: string,
    key: string,
    body: Buffer,
    contentType?: string,
    headers?: Record<string, string>,
  ) =>
    signed('PUT', `/${bucket}/${key}`, { body, contentType, headers }).then(
      (r) => {
        expect(r.status).toBe(200);
        return r;
      },
    );

  function presigned(
    method: 'GET' | 'HEAD',
    bucket: string,
    key: string,
    extra: Record<string, string> = {},
  ): Promise<Res> {
    const p = `/${bucket}/${key}`;
    const q = presignQuery({
      method,
      host,
      path: p,
      accessKeyId: ak,
      secretAccessKey: sk,
      extraQuery: extra,
    });
    return raw(method, `${p}?${q}`, { Host: host });
  }

  beforeAll(async () => {
    process.env.DATABASE_PATH = DB;
    process.env.STORAGE_ROOT = ROOT;
    process.env.TYPEORM_SYNC = 'true';
    process.env.NODE_ENV = 'test';
    process.env.JWT_ACCESS_SECRET = 'test-access-secret-min-32-characters!';
    process.env.MASTER_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.ADMIN_BOOTSTRAP_USERNAME = USER;
    process.env.ADMIN_BOOTSTRAP_PASSWORD = PASS;
    process.env.ADMIN_THROTTLE_LIMIT = '10000';
    process.env.ADMIN_THROTTLE_TTL_MS = '60000';
    process.env.S3_THROTTLE_LIMIT = '10000';
    process.env.S3_THROTTLE_TTL_MS = '60000';
    process.env.BROWSER_REDIRECT_URL = '';
    await fs.rm(DB, { force: true });
    await fs.rm(ROOT, { recursive: true, force: true });
    await fs.mkdir(ROOT, { recursive: true });

    const fixture = await Test.createTestingModule({
      imports: [AdminAppModule],
    }).compile();
    adminApp = fixture.createNestApplication();
    adminApp.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await adminApp.init();
    s3App = await NestFactory.create(S3AppModule, { bodyParser: false });
    s3App.enableCors(
      s3CorsOptionsDelegate(s3App.get(StorageService), ['https://corenty.com']),
    );
    await s3App.init();
    await s3App.listen(0, '127.0.0.1');
    const addr = s3App.getHttpServer().address() as { port: number };
    port = addr.port;
    host = `127.0.0.1:${port}`;

    const login = await request(adminApp.getHttpServer())
      .post('/auth/login')
      .send({ username: USER, password: PASS })
      .expect(200);
    jwt = login.body.accessToken as string;
    for (const name of [PRIV, PUB]) {
      await request(adminApp.getHttpServer())
        .post('/buckets')
        .set('Authorization', `Bearer ${jwt}`)
        .send({ name })
        .expect(201);
    }
    await request(adminApp.getHttpServer())
      .put(`/buckets/${PUB}/visibility`)
      .set('Authorization', `Bearer ${jwt}`)
      .send({ publicRead: true })
      .expect(200);
    const creds = await request(adminApp.getHttpServer())
      .get('/auth/s3-credentials')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(200);
    ak = creds.body.accessKey as string;
    sk = creds.body.secretKey as string;
  }, 120000);

  afterAll(async () => {
    await adminApp.close();
    await s3App.close();
    await fs.rm(DB, { force: true });
    await fs.rm(ROOT, { recursive: true, force: true });
  });

  describe('Content-Type', () => {
    it('returns the Content-Type sent on PutObject for GET and HEAD', async () => {
      await put(PUB, 'doc/a.bin', PDF, 'application/pdf');
      for (const m of ['GET', 'HEAD']) {
        const r = await raw(m, `/${PUB}/doc/a.bin`);
        expect(r.status).toBe(200);
        expect(r.headers['content-type']).toBe('application/pdf');
      }
    });

    it('falls back to the extension when the client sent a generic type', async () => {
      await put(PUB, 'doc/b.pdf', PDF, 'application/octet-stream');
      const r = await raw('GET', `/${PUB}/doc/b.pdf`);
      expect(r.headers['content-type']).toBe('application/pdf');
    });

    it('falls back to magic bytes when there is no extension and no useful type', async () => {
      await put(PUB, 'doc/noext', PDF, 'application/octet-stream');
      const r = await raw('HEAD', `/${PUB}/doc/noext`);
      expect(r.headers['content-type']).toBe('application/pdf');
    });

    it('uses application/octet-stream when nothing is known', async () => {
      await put(
        PUB,
        'doc/blob.zzz',
        Buffer.from([0, 1, 2, 3, 0, 9]),
        undefined,
      );
      const r = await raw('GET', `/${PUB}/doc/blob.zzz`);
      expect(r.headers['content-type']).toBe('application/octet-stream');
    });

    it('overwrite without a type does not keep the old stored type', async () => {
      await put(PUB, 'doc/over.dat', Buffer.from('one'), 'image/png');
      await put(PUB, 'doc/over.dat', Buffer.from('two'), 'text/csv');
      expect(
        (await raw('HEAD', `/${PUB}/doc/over.dat`)).headers['content-type'],
      ).toContain('text/csv');
      await put(PUB, 'doc/over.dat', Buffer.from([0, 1, 2]), undefined);
      expect(
        (await raw('HEAD', `/${PUB}/doc/over.dat`)).headers['content-type'],
      ).toBe('application/octet-stream');
    });

    it.each(['bogus', 'text/html, text/plain', 'text/html;;;', '<script>/x'])(
      'ignores a malformed Content-Type (%s) and falls back to the extension',
      async (bad) => {
        await put(PUB, 'doc/c.pdf', PDF, bad);
        const r = await raw('GET', `/${PUB}/doc/c.pdf`);
        expect(r.headers['content-type']).toBe('application/pdf');
      },
    );

    it('delete removes metadata: a re-created object does not inherit it', async () => {
      await put(PUB, 'doc/del.dat', Buffer.from('x'), 'image/gif');
      await signed('DELETE', `/${PUB}/doc/del.dat`);
      await put(PUB, 'doc/del.dat', Buffer.from([0, 1]), undefined);
      expect(
        (await raw('HEAD', `/${PUB}/doc/del.dat`)).headers['content-type'],
      ).toBe('application/octet-stream');
    });

    it('multipart upload stores the Content-Type given at initiate', async () => {
      const base = `/${PUB}/mp/video.dat`;
      const init = await signed('POST', `${base}?uploads`, {
        contentType: 'video/mp4',
        body: Buffer.from(' '),
      });
      expect(init.status).toBe(200);
      const uploadId = /<UploadId>([^<]+)</.exec(init.body.toString())![1];
      const part = await signed(
        'PUT',
        `${base}?partNumber=1&uploadId=${encodeURIComponent(uploadId)}`,
        { body: Buffer.from('partdata') },
      );
      expect(part.status).toBe(200);
      const done = await signed(
        'POST',
        `${base}?uploadId=${encodeURIComponent(uploadId)}`,
        {
          body: Buffer.from(
            '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>',
          ),
          contentType: 'application/xml',
        },
      );
      expect(done.status).toBe(200);
      const r = await raw('GET', base);
      expect(r.headers['content-type']).toBe('video/mp4');
      expect(r.body.toString()).toBe('partdata');
    });

    it('admin upload stores the multipart part type and extension fallback', async () => {
      await request(adminApp.getHttpServer())
        .post(`/buckets/${PUB}/objects/upload`)
        .set('Authorization', `Bearer ${jwt}`)
        .field('key', 'admin/report.pdf')
        .attach('file', PDF, {
          filename: 'report.pdf',
          contentType: 'application/pdf',
        })
        .expect(201);
      const r = await raw('GET', `/${PUB}/admin/report.pdf`);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('application/pdf');
      expect(r.body.equals(PDF)).toBe(true);
      await request(adminApp.getHttpServer())
        .post(`/buckets/${PUB}/objects/upload`)
        .set('Authorization', `Bearer ${jwt}`)
        .field('key', 'admin/noext')
        .attach('file', PDF, {
          filename: 'x',
          contentType: 'application/octet-stream',
        })
        .expect(201);
      expect(
        (await raw('HEAD', `/${PUB}/admin/noext`)).headers['content-type'],
      ).toBe('application/pdf');
    });
  });

  describe('Content-Disposition, Cache-Control, Last-Modified', () => {
    it('serves pdf inline by default with a file name', async () => {
      await put(PUB, 'disp/deck.pdf', PDF, 'application/pdf');
      const r = await raw('GET', `/${PUB}/disp/deck.pdf`);
      expect(r.headers['content-disposition']).toMatch(
        /^inline; filename="deck\.pdf"/,
      );
    });

    it('stores and returns Content-Disposition and Cache-Control from PutObject', async () => {
      await put(PUB, 'disp/d.bin', PDF, 'application/pdf', {
        'Content-Disposition': 'attachment; filename="x.pdf"',
        'Cache-Control': 'public, max-age=3600',
      });
      const r = await raw('HEAD', `/${PUB}/disp/d.bin`);
      expect(r.headers['content-disposition']).toBe(
        'attachment; filename="x.pdf"',
      );
      expect(r.headers['cache-control']).toBe('public, max-age=3600');
    });

    it('sends a Last-Modified HTTP date and keeps nosniff', async () => {
      const r = await raw('GET', `/${PUB}/disp/deck.pdf`);
      expect(r.headers['last-modified']).toMatch(/GMT$/);
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    });
  });

  describe('ETag', () => {
    it('is the quoted MD5 of a single PUT, returned by PUT, GET, HEAD and list', async () => {
      const body = Buffer.from('etag body');
      const p = await put(PUB, 'etag/e.txt', body, 'text/plain');
      expect(p.headers.etag).toBe(`"${md5(body)}"`);
      const g = await raw('GET', `/${PUB}/etag/e.txt`);
      const h = await raw('HEAD', `/${PUB}/etag/e.txt`);
      expect(g.headers.etag).toBe(`"${md5(body)}"`);
      expect(h.headers.etag).toBe(`"${md5(body)}"`);
      const list = await signed('GET', `/${PUB}?list-type=2&prefix=etag%2F`);
      expect(list.body.toString()).toContain(
        `<ETag>&quot;${md5(body)}&quot;</ETag>`,
      );
    });

    it('changes when the object changes and is stable otherwise', async () => {
      await put(PUB, 'etag/s.txt', Buffer.from('v1'), 'text/plain');
      const a = (await raw('HEAD', `/${PUB}/etag/s.txt`)).headers.etag;
      const a2 = (await raw('HEAD', `/${PUB}/etag/s.txt`)).headers.etag;
      expect(a2).toBe(a);
      await put(PUB, 'etag/s.txt', Buffer.from('v2!'), 'text/plain');
      const b = (await raw('HEAD', `/${PUB}/etag/s.txt`)).headers.etag;
      expect(b).not.toBe(a);
    });
  });

  describe('Range', () => {
    const url = `/${PUB}/range/r.pdf`;
    beforeAll(async () => {
      await put(PUB, 'range/r.pdf', PDF, 'application/pdf');
    });

    it('advertises Accept-Ranges on GET and HEAD', async () => {
      expect((await raw('GET', url)).headers['accept-ranges']).toBe('bytes');
      expect((await raw('HEAD', url)).headers['accept-ranges']).toBe('bytes');
    });

    it('serves bytes=a-b as 206 with Content-Range and exact bytes', async () => {
      const r = await raw('GET', url, { Range: 'bytes=10-19' });
      expect(r.status).toBe(206);
      expect(r.headers['content-range']).toBe(`bytes 10-19/${PDF.length}`);
      expect(r.headers['content-length']).toBe('10');
      expect(r.body.equals(PDF.subarray(10, 20))).toBe(true);
      expect(r.headers['content-type']).toBe('application/pdf');
      expect(r.headers.etag).toBe(`"${md5(PDF)}"`);
    });

    it('serves open ended bytes=a- and suffix bytes=-n', async () => {
      const open = await raw('GET', url, { Range: `bytes=${PDF.length - 5}-` });
      expect(open.status).toBe(206);
      expect(open.body.equals(PDF.subarray(PDF.length - 5))).toBe(true);
      const suffix = await raw('GET', url, { Range: 'bytes=-7' });
      expect(suffix.status).toBe(206);
      expect(suffix.headers['content-range']).toBe(
        `bytes ${PDF.length - 7}-${PDF.length - 1}/${PDF.length}`,
      );
      expect(suffix.body.equals(PDF.subarray(PDF.length - 7))).toBe(true);
    });

    it('clamps an end beyond the size and a suffix larger than the object', async () => {
      const r = await raw('GET', url, {
        Range: `bytes=${PDF.length - 3}-99999999`,
      });
      expect(r.status).toBe(206);
      expect(r.body.length).toBe(3);
      const big = await raw('GET', url, { Range: 'bytes=-99999999' });
      expect(big.status).toBe(206);
      expect(big.body.equals(PDF)).toBe(true);
    });

    it('answers 416 with Content-Range */size when unsatisfiable', async () => {
      const r = await raw('GET', url, { Range: `bytes=${PDF.length}-` });
      expect(r.status).toBe(416);
      expect(r.headers['content-range']).toBe(`bytes */${PDF.length}`);
      expect(r.body.toString()).toContain('<Code>InvalidRange</Code>');
    });

    it('ignores malformed range requests (full 200)', async () => {
      for (const v of ['bytes=abc', 'items=0-5', 'bytes=5-2', 'bytes=0-1,x']) {
        const r = await raw('GET', url, { Range: v });
        expect(r.status).toBe(200);
        expect(r.body.length).toBe(PDF.length);
      }
    });

    it('a well-formed multi-range request is answered as multipart/byteranges since 0.3.0 (0.2.0 ignored it)', async () => {
      const r = await raw('GET', url, { Range: 'bytes=0-1,4-5' });
      expect(r.status).toBe(206);
      expect(String(r.headers['content-type'])).toMatch(
        /^multipart\/byteranges; boundary=/,
      );
    });

    it('HEAD with Range reports 206 headers and no body', async () => {
      const r = await raw('HEAD', url, { Range: 'bytes=0-9' });
      expect(r.status).toBe(206);
      expect(r.headers['content-length']).toBe('10');
      expect(r.body.length).toBe(0);
    });

    it('If-Range with a matching ETag keeps the range, a stale one returns the full object', async () => {
      const ok = await raw('GET', url, {
        Range: 'bytes=0-4',
        'If-Range': `"${md5(PDF)}"`,
      });
      expect(ok.status).toBe(206);
      const stale = await raw('GET', url, {
        Range: 'bytes=0-4',
        'If-Range': '"0000"',
      });
      expect(stale.status).toBe(200);
      expect(stale.body.length).toBe(PDF.length);
    });

    it('works for objects in an encrypt-at-rest bucket', async () => {
      const name = 'objs-sealed';
      await request(adminApp.getHttpServer())
        .post('/buckets')
        .set('Authorization', `Bearer ${jwt}`)
        .send({ name, encryptAtRest: true })
        .expect(201);
      await put(name, 's.pdf', PDF, 'application/pdf');
      const r = await signed('GET', `/${name}/s.pdf`, {
        headers: { Range: 'bytes=100-199' },
      });
      expect(r.status).toBe(206);
      expect(r.body.equals(PDF.subarray(100, 200))).toBe(true);
      const full = await signed('GET', `/${name}/s.pdf`);
      expect(full.body.equals(PDF)).toBe(true);
      expect(full.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    });
  });

  describe('conditional requests', () => {
    const url = `/${PUB}/cond/c.txt`;
    let etag: string;
    let lastModified: string;
    beforeAll(async () => {
      await put(PUB, 'cond/c.txt', Buffer.from('conditional'), 'text/plain');
      const h = await raw('HEAD', url);
      etag = h.headers.etag as string;
      lastModified = h.headers['last-modified'] as string;
    });

    it('If-None-Match with the current ETag returns 304 without body', async () => {
      const r = await raw('GET', url, { 'If-None-Match': etag });
      expect(r.status).toBe(304);
      expect(r.body.length).toBe(0);
      expect(r.headers.etag).toBe(etag);
    });

    it('If-None-Match with another ETag, a list and * behave per RFC 9110', async () => {
      expect(
        (await raw('GET', url, { 'If-None-Match': '"nope"' })).status,
      ).toBe(200);
      expect(
        (await raw('GET', url, { 'If-None-Match': `"a", ${etag}` })).status,
      ).toBe(304);
      expect((await raw('GET', url, { 'If-None-Match': '*' })).status).toBe(
        304,
      );
    });

    it('If-Modified-Since with the current Last-Modified returns 304, an older date 200', async () => {
      expect(
        (await raw('GET', url, { 'If-Modified-Since': lastModified })).status,
      ).toBe(304);
      expect(
        (
          await raw('GET', url, {
            'If-Modified-Since': 'Thu, 01 Jan 2015 00:00:00 GMT',
          })
        ).status,
      ).toBe(200);
    });

    it('If-Match mismatch returns 412; If-Match match returns 200', async () => {
      const bad = await raw('GET', url, { 'If-Match': '"nope"' });
      expect(bad.status).toBe(412);
      expect(bad.body.toString()).toContain('<Code>PreconditionFailed</Code>');
      expect((await raw('GET', url, { 'If-Match': etag })).status).toBe(200);
    });

    it('If-Unmodified-Since in the past returns 412', async () => {
      const r = await raw('HEAD', url, {
        'If-Unmodified-Since': 'Thu, 01 Jan 2015 00:00:00 GMT',
      });
      expect(r.status).toBe(412);
    });

    it('does not weaken auth: a private object still needs a signature even with If-None-Match', async () => {
      await put(PRIV, 'cond/p.txt', Buffer.from('secret'), 'text/plain');
      const r = await raw('GET', `/${PRIV}/cond/p.txt`, {
        'If-None-Match': '*',
      });
      expect(r.status).toBe(403);
    });
  });

  describe('safe serving of user-controlled types (XSS)', () => {
    it.each([
      ['text/html', 'x.html'],
      ['image/svg+xml', 'x.svg'],
      ['application/xml', 'x.xml'],
      ['application/xhtml+xml', 'x.xhtml'],
      ['text/javascript', 'x.js'],
    ])('%s is never rendered inline from the S3 origin', async (type, key) => {
      await put(
        PUB,
        `xss/${key}`,
        Buffer.from('<script>alert(1)</script>'),
        type,
      );
      const r = await raw('GET', `/${PUB}/xss/${key}`);
      expect(r.headers['content-disposition']).toMatch(/^attachment/);
      expect(r.headers['content-security-policy']).toContain('sandbox');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    });

    it('an .html key uploaded as octet-stream is derived as text/html and forced to attachment', async () => {
      await put(
        PUB,
        'xss/derived.html',
        Buffer.from('<h1>x</h1>'),
        'application/octet-stream',
      );
      const r = await raw('GET', `/${PUB}/xss/derived.html`);
      expect(r.headers['content-type']).toContain('text/html');
      expect(r.headers['content-disposition']).toMatch(/^attachment/);
    });

    it('pdf keeps working inline without a sandbox CSP (Chrome PDF viewer needs that)', async () => {
      const r = await raw('GET', `/${PUB}/disp/deck.pdf`);
      expect(r.headers['content-security-policy']).toBeUndefined();
    });

    it('anonymous response-content-type is ignored, so a crafted public URL cannot turn text into html', async () => {
      await put(
        PUB,
        'xss/plain.txt',
        Buffer.from('<script>1</script>'),
        'text/plain',
      );
      const r = await raw(
        'GET',
        `/${PUB}/xss/plain.txt?response-content-type=text%2Fhtml`,
      );
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toContain('text/plain');
    });

    it('a signed response-content-type of an active type is still attachment + sandbox', async () => {
      const r = await presigned('GET', PUB, 'xss/plain.txt', {
        'response-content-type': 'text/html',
      });
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toContain('text/html');
      expect(r.headers['content-disposition']).toMatch(/^attachment/);
      expect(r.headers['content-security-policy']).toContain('sandbox');
    });
  });

  describe('presigned response-* overrides (S3 behaviour)', () => {
    it('honours response-content-type and response-content-disposition on a signed GET of a private object', async () => {
      await put(PRIV, 'ov/o.bin', PDF, 'application/octet-stream');
      const r = await presigned('GET', PRIV, 'ov/o.bin', {
        'response-content-type': 'application/pdf',
        'response-content-disposition': 'attachment; filename="renamed.pdf"',
        'response-cache-control': 'no-store',
      });
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('application/pdf');
      expect(r.headers['content-disposition']).toBe(
        'attachment; filename="renamed.pdf"',
      );
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.body.equals(PDF)).toBe(true);
    });

    it('rejects a CR/LF injection in an override value', async () => {
      const r = await presigned('GET', PRIV, 'ov/o.bin', {
        'response-content-disposition': 'inline\r\nX-Evil: 1',
      });
      expect(r.headers['x-evil']).toBeUndefined();
      expect([200, 400]).toContain(r.status);
    });

    it('on a public bucket a signed override is honoured, an anonymous disposition=attachment too', async () => {
      const signedRes = await presigned('GET', PUB, 'disp/deck.pdf', {
        'response-content-disposition': 'attachment; filename="deck-final.pdf"',
      });
      expect(signedRes.headers['content-disposition']).toBe(
        'attachment; filename="deck-final.pdf"',
      );
      const anon = await raw(
        'GET',
        `/${PUB}/disp/deck.pdf?response-content-disposition=${encodeURIComponent('attachment; filename="dl.pdf"')}`,
      );
      expect(anon.headers['content-disposition']).toBe(
        'attachment; filename="dl.pdf"',
      );
    });

    it('presigned GET supports Range and conditional requests', async () => {
      const r = await presigned('GET', PRIV, 'ov/o.bin');
      expect(r.status).toBe(200);
      expect(r.headers['accept-ranges']).toBe('bytes');
      const etag = r.headers.etag as string;
      const p = `/${PRIV}/ov/o.bin`;
      const q = presignQuery({
        method: 'GET',
        host,
        path: p,
        accessKeyId: ak,
        secretAccessKey: sk,
      });
      const ranged = await raw('GET', `${p}?${q}`, {
        Host: host,
        Range: 'bytes=0-7',
      });
      expect(ranged.status).toBe(206);
      expect(ranged.body.equals(PDF.subarray(0, 8))).toBe(true);
      const nm = await raw('GET', `${p}?${q}`, {
        Host: host,
        'If-None-Match': etag,
      });
      expect(nm.status).toBe(304);
    });
  });

  describe('malformed aws-chunked uploads are refused and never stored (data-integrity guard)', () => {
    // Since 0.3.0 well-formed aws-chunked bodies are decoded (see upload-integrity.e2e-spec.ts). What must
    // stay true from 0.2.0: a body carrying chunk framing is never stored as the object. A streaming
    // request without x-amz-decoded-content-length cannot be validated and is refused precisely.
    it.each([
      'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
      'STREAMING-AWS4-HMAC-SHA256-PAYLOAD',
    ])(
      'a PUT with x-amz-content-sha256=%s but no x-amz-decoded-content-length is 411 MissingContentLength and nothing is stored',
      async (sha) => {
        const framed = Buffer.from('5\r\nhello\r\n0\r\n\r\n');
        const r = await signed('PUT', `/${PRIV}/chunked/${sha}.txt`, {
          body: framed,
          contentType: 'text/plain',
          headers: { 'X-Amz-Content-Sha256': sha },
        });
        expect(r.status).toBe(411);
        expect(r.body.toString()).toContain(
          '<Code>MissingContentLength</Code>',
        );
        const get = await signed('GET', `/${PRIV}/chunked/${sha}.txt`);
        expect(get.status).toBe(404);
      },
    );

    it('Content-Encoding aws-chunked without a STREAMING-* payload hash is 400 InvalidRequest and nothing is stored', async () => {
      const r = await signed('PUT', `/${PRIV}/chunked/enc.txt`, {
        body: Buffer.from('hello'),
        contentType: 'text/plain',
        headers: { 'Content-Encoding': 'aws-chunked' },
      });
      expect(r.status).toBe(400);
      expect(r.body.toString()).toContain('<Code>InvalidRequest</Code>');
      expect((await signed('GET', `/${PRIV}/chunked/enc.txt`)).status).toBe(
        404,
      );
    });
  });

  describe('CopyObject never stores an empty object (0.2.0 answered 501 for it; 0.3.0 copies, see object-metadata.e2e-spec.ts)', () => {
    it('PUT with x-amz-copy-source copies the source bytes, not an empty body', async () => {
      await put(PRIV, 'copy/src.txt', Buffer.from('source'), 'text/plain');
      const r = await signed('PUT', `/${PRIV}/copy/dst.txt`, {
        headers: { 'x-amz-copy-source': `/${PRIV}/copy/src.txt` },
      });
      expect(r.status).toBe(200);
      const got = await signed('GET', `/${PRIV}/copy/dst.txt`);
      expect(got.status).toBe(200);
      expect(got.body.toString()).toBe('source');
    });

    it('a copy whose source is missing leaves no object behind', async () => {
      const r = await signed('PUT', `/${PRIV}/copy/ghost-dst.txt`, {
        headers: { 'x-amz-copy-source': `/${PRIV}/copy/ghost-src.txt` },
      });
      expect(r.status).toBe(404);
      expect((await signed('GET', `/${PRIV}/copy/ghost-dst.txt`)).status).toBe(
        404,
      );
    });
  });

  describe('CORS for public reads', () => {
    const origin = { Origin: 'https://other.example' };
    it('GET on a public bucket from a foreign origin gets ACAO * and exposed headers', async () => {
      const r = await raw('GET', `/${PUB}/disp/deck.pdf`, origin);
      expect(r.headers['access-control-allow-origin']).toBe('*');
      expect(r.headers['access-control-allow-credentials']).toBeUndefined();
      expect(String(r.headers['access-control-expose-headers'])).toMatch(
        /Content-Range/i,
      );
    });
    it('preflight for GET with Range on a public bucket is answered for any origin', async () => {
      const r = await raw('OPTIONS', `/${PUB}/disp/deck.pdf`, {
        ...origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'range,if-none-match',
      });
      expect(r.status).toBe(204);
      expect(r.headers['access-control-allow-origin']).toBe('*');
      expect(String(r.headers['access-control-allow-methods'])).toMatch(/GET/);
      expect(String(r.headers['access-control-allow-methods'])).not.toMatch(
        /PUT|DELETE|POST/,
      );
      expect(
        String(r.headers['access-control-allow-headers']).toLowerCase(),
      ).toContain('range');
    });
    it('no wildcard for writes on a public bucket, nor for reads of a private bucket', async () => {
      const put = await raw('OPTIONS', `/${PUB}/x.txt`, {
        ...origin,
        'Access-Control-Request-Method': 'PUT',
      });
      expect(put.headers['access-control-allow-origin']).toBeUndefined();
      const priv = await raw('OPTIONS', `/${PRIV}/cond/p.txt`, {
        ...origin,
        'Access-Control-Request-Method': 'GET',
      });
      expect(priv.headers['access-control-allow-origin']).toBeUndefined();
      const privGet = await raw('GET', `/${PRIV}/cond/p.txt`, origin);
      expect(privGet.headers['access-control-allow-origin']).toBeUndefined();
    });
    it('the configured origin keeps working for every method', async () => {
      const r = await raw('OPTIONS', `/${PRIV}/cond/p.txt`, {
        Origin: 'https://corenty.com',
        'Access-Control-Request-Method': 'PUT',
      });
      expect(r.headers['access-control-allow-origin']).toBe(
        'https://corenty.com',
      );
    });
  });

  describe('Cache-Control default and future If-Modified-Since', () => {
    it('public objects without a stored value revalidate (ETag + must-revalidate)', async () => {
      const r = await raw('HEAD', `/${PUB}/disp/deck.pdf`);
      expect(r.headers['cache-control']).toBe(
        'public, max-age=0, must-revalidate',
      );
    });
    it('private objects are never marked public', async () => {
      const r = await presigned('GET', PRIV, 'ov/o.bin');
      expect(r.headers['cache-control']).toBe(
        'private, max-age=0, must-revalidate',
      );
    });
    it('If-Modified-Since in the future returns 304', async () => {
      const r = await raw('GET', `/${PUB}/disp/deck.pdf`, {
        'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT',
      });
      expect(r.status).toBe(304);
    });
  });

  describe('file types (pdf png jpg svg html mp4 zip txt json docx unknown)', () => {
    const cases: [string, string, string, boolean][] = [
      ['a.pdf', 'application/pdf', 'inline', false],
      ['a.png', 'image/png', 'inline', false],
      ['a.jpg', 'image/jpeg', 'inline', false],
      ['a.svg', 'image/svg+xml', 'attachment', true],
      ['a.html', 'text/html; charset=utf-8', 'attachment', true],
      ['a.mp4', 'video/mp4', 'inline', false],
      ['a.zip', 'application/zip', '', false],
      ['a.txt', 'text/plain; charset=utf-8', 'inline', false],
      ['a.json', 'application/json; charset=utf-8', 'inline', false],
      [
        'a.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '',
        false,
      ],
      ['a.unknownext', 'application/octet-stream', '', false],
    ];
    it.each(cases)(
      '%s uploaded with no useful type is served as %s',
      async (key, type, disp, sandbox) => {
        const body = Buffer.from(
          Array.from({ length: 300 }, (_, i) => (i * 7) % 256),
        );
        await put(PUB, `ft/${key}`, body, 'application/octet-stream');
        const g = await raw('GET', `/${PUB}/ft/${key}`);
        expect(g.headers['content-type']).toBe(type);
        expect(
          String(g.headers['content-disposition'] ?? '').startsWith(disp),
        ).toBe(true);
        expect(!!g.headers['content-security-policy']).toBe(sandbox);
        const r = await raw('GET', `/${PUB}/ft/${key}`, {
          Range: 'bytes=10-19',
        });
        expect(r.status).toBe(206);
        expect(r.body.equals(body.subarray(10, 20))).toBe(true);
        const h = await raw('HEAD', `/${PUB}/ft/${key}`);
        for (const n of [
          'content-type',
          'content-length',
          'etag',
          'last-modified',
          'content-disposition',
          'cache-control',
        ]) {
          expect(h.headers[n]).toBe(g.headers[n]);
        }
      },
    );
  });

  describe('keys with special characters', () => {
    it.each([
      'sp ace/ü ni.txt',
      'plus+and&amp=eq.txt',
      'a%2Fb.txt',
      'dir/ünï/日本語.txt',
      "q'uo(te).txt",
    ])('%s round trips', async (key) => {
      const enc = key
        .split('/')
        .map((s) =>
          encodeURIComponent(s).replace(
            /[!'()*]/g,
            (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
          ),
        )
        .join('/');
      await put(PUB, enc, Buffer.from('sp'), 'text/plain');
      const g = await raw('GET', `/${PUB}/${enc}`);
      expect(g.status).toBe(200);
      expect(g.body.toString()).toBe('sp');
    });
  });

  describe('security invariants unchanged', () => {
    it('public bucket root and listing stay denied (403)', async () => {
      expect((await raw('GET', `/${PUB}`)).status).toBe(403);
      expect((await raw('GET', `/${PUB}?list-type=2`)).status).toBe(403);
      expect((await raw('GET', `/${PUB}/`)).status).toBe(403);
    });

    it('anonymous PUT and DELETE are rejected', async () => {
      expect(
        (
          await raw(
            'PUT',
            `/${PUB}/anon.txt`,
            { 'Content-Type': 'text/plain' },
            Buffer.from('x'),
          )
        ).status,
      ).toBe(403);
      expect((await raw('DELETE', `/${PUB}/disp/deck.pdf`)).status).toBe(403);
    });

    it('internal metadata is not reachable as an object or listed', async () => {
      const r = await raw('GET', `/${PUB}/.lv-s3/meta/anything.json`);
      expect([403, 404]).toContain(r.status);
      const list = await signed('GET', `/${PUB}?list-type=2`);
      expect(list.body.toString()).not.toContain('.lv-s3');
    });

    it('a missing key is still 404 NoSuchKey', async () => {
      const r = await raw('GET', `/${PUB}/nope/missing.pdf`);
      expect(r.status).toBe(404);
      expect(r.body.toString()).toContain('NoSuchKey');
    });
  });
});
