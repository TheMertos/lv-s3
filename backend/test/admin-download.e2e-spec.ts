import * as request from 'supertest';
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * Admin console download (GET /buckets/:name/objects/download): always an attachment, but with the resolved type
 * (stored, extension, magic bytes) instead of application/octet-stream, nosniff, and the active-content sandbox.
 */
describe('Admin object download (e2e)', () => {
  let h: Harness;
  const B = 'admin-dl-bkt';

  beforeAll(async () => {
    h = await startHarness('admindl');
    await h.createBucket(B);
    await h.signed('PUT', `/${B}/docs/deck.pdf`, {
      body: Buffer.from('%PDF-1.4 test'),
      contentType: 'application/pdf',
    });
    await h.signed('PUT', `/${B}/web/page.html`, {
      body: Buffer.from('<h1>x</h1><script>1</script>'),
      contentType: 'text/html',
    });
    await h.signed('PUT', `/${B}/web/vector.svg`, {
      body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      contentType: 'image/svg+xml',
    });
    await h.signed('PUT', `/${B}/misc/noext`, {
      body: Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
      ]),
      contentType: 'application/octet-stream',
    });
    await h.signed('PUT', `/${B}/misc/notes.txt`, {
      body: Buffer.from('hello'),
      contentType: 'text/plain',
    });
    await h.signed(
      'PUT',
      `/${B}/misc/ünï cödé.txt`
        .split('/')
        .map(encodeURIComponent)
        .join('/')
        .replace(/%2F/g, '/') as string,
      {
        body: Buffer.from('unicode'),
        contentType: 'text/plain',
      },
    );
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const download = (key: string) =>
    request(h.adminApp.getHttpServer())
      .get(`/buckets/${B}/objects/download`)
      .query({ key })
      .set('Authorization', `Bearer ${h.jwt}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

  it('a PDF is application/pdf, attachment, nosniff', async () => {
    const r = await download('docs/deck.pdf');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['content-disposition']).toMatch(
      /^attachment; filename="deck.pdf"/,
    );
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect((r.body as Buffer).toString()).toBe('%PDF-1.4 test');
  });

  it('text gets a charset and stays an attachment', async () => {
    const r = await download('misc/notes.txt');
    expect(r.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(r.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('HTML is an attachment with the sandbox CSP, and is never inline', async () => {
    const r = await download('web/page.html');
    expect(r.headers['content-type']).toMatch(/^text\/html/);
    expect(r.headers['content-disposition']).toMatch(/^attachment/);
    expect(r.headers['content-security-policy']).toMatch(/sandbox/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('SVG likewise', async () => {
    const r = await download('web/vector.svg');
    expect(r.headers['content-disposition']).toMatch(/^attachment/);
    expect(r.headers['content-security-policy']).toMatch(/sandbox/);
  });

  it('an object without extension and a generic stored type is sniffed from its magic bytes', async () => {
    const r = await download('misc/noext');
    expect(r.headers['content-type']).toBe('image/png');
  });

  it('a bucket that allows active content inline does NOT make the admin download inline (it is a download)', async () => {
    await request(h.adminApp.getHttpServer())
      .put(`/buckets/${B}/active-content`)
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ allowInline: true })
      .expect(200);
    const r = await download('web/page.html');
    expect(r.headers['content-disposition']).toMatch(/^attachment/);
    await request(h.adminApp.getHttpServer())
      .put(`/buckets/${B}/active-content`)
      .set('Authorization', `Bearer ${h.jwt}`)
      .send({ allowInline: false })
      .expect(200);
  });

  it('the filename is sanitised and a unicode name is carried in filename*', async () => {
    const r = await download('misc/ünï cödé.txt');
    expect(r.status).toBe(200);
    const cd = String(r.headers['content-disposition']);
    expect(cd).toMatch(/^attachment; filename="[\w.\-()+@]+"/);
    expect(cd).toContain("filename*=UTF-8''%C3%BCn%C3%AF%20c%C3%B6d%C3%A9.txt");
  });

  it('a missing key is 404 and a missing key parameter is 400', async () => {
    expect((await download('nope/missing.bin')).status).toBe(404);
    const r = await request(h.adminApp.getHttpServer())
      .get(`/buckets/${B}/objects/download`)
      .set('Authorization', `Bearer ${h.jwt}`);
    expect(r.status).toBe(400);
  });

  it('requires an admin token', async () => {
    const r = await request(h.adminApp.getHttpServer())
      .get(`/buckets/${B}/objects/download`)
      .query({ key: 'docs/deck.pdf' });
    expect([401, 403]).toContain(r.status);
  });
});
