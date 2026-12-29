import { startHarness, type Harness } from './helpers/s3-harness';
import { presignQuery } from './helpers/sigv4-s3-sign';

/**
 * Presigned URL validity window (openspec change presign-and-clock) over real HTTP:
 * a link lives until `X-Amz-Date + X-Amz-Expires`, header-signed requests keep the clock-skew window.
 */
describe('Presigned URL expiry (e2e)', () => {
  let h: Harness;
  const BUCKET = 'presign-bkt';
  const KEY = 'files/report.txt';
  const P = `/${BUCKET}/${KEY}`;
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;

  beforeAll(async () => {
    h = await startHarness('presign');
    await h.createBucket(BUCKET);
    const put = await h.signed('PUT', P, {
      body: Buffer.from('hello presign'),
      contentType: 'text/plain',
    });
    expect(put.status).toBe(200);
  }, 120000);

  afterAll(async () => {
    await h.close();
  });

  it('serves a link signed one hour ago with X-Amz-Expires=86400', async () => {
    const r = await h.presignedAt('GET', P, {
      signedAt: new Date(Date.now() - HOUR),
      expires: 86400,
    });
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('hello presign');
  });

  it('serves a link signed six days ago with the 7 day maximum', async () => {
    const r = await h.presignedAt('GET', P, {
      signedAt: new Date(Date.now() - 6 * DAY),
      expires: 604800,
    });
    expect(r.status).toBe(200);
  });

  it('refuses an expired link with AccessDenied "Request has expired"', async () => {
    const r = await h.presignedAt('GET', P, {
      signedAt: new Date(Date.now() - 2 * HOUR),
      expires: 3600,
    });
    expect(r.status).toBe(403);
    expect(r.body.toString()).toContain('<Code>AccessDenied</Code>');
    expect(r.body.toString()).toContain('Request has expired');
  });

  it('refuses a link dated one hour in the future with RequestTimeTooSkewed', async () => {
    const r = await h.presignedAt('GET', P, {
      signedAt: new Date(Date.now() + HOUR),
      expires: 300,
    });
    expect(r.status).toBe(403);
    expect(r.body.toString()).toContain('<Code>RequestTimeTooSkewed</Code>');
  });

  it('accepts a link dated a minute in the future (small clock difference)', async () => {
    const r = await h.presignedAt('GET', P, {
      signedAt: new Date(Date.now() + 60_000),
      expires: 300,
    });
    expect(r.status).toBe(200);
  });

  it.each(['691200', '0', '-5', 'abc'])(
    'refuses X-Amz-Expires=%s with AuthorizationQueryParametersError',
    async (raw) => {
      const r = await h.presignedAt('GET', P, { expiresRaw: raw });
      expect(r.status).toBe(400);
      expect(r.body.toString()).toContain(
        '<Code>AuthorizationQueryParametersError</Code>',
      );
    },
  );

  it('refuses a link whose X-Amz-Expires was altered after signing (SignatureDoesNotMatch)', async () => {
    const ok = await h.presignedAt('GET', P, { expires: 300 });
    expect(ok.status).toBe(200);
    // Build a valid link, then change the signed lifetime in the URL.
    const q = presignQuery({
      method: 'GET',
      host: h.host,
      path: P,
      accessKeyId: h.ak,
      secretAccessKey: h.sk,
      expires: 300,
    }).replace('X-Amz-Expires=300', 'X-Amz-Expires=604800');
    const r = await h.raw('GET', `${P}?${q}`, { Host: h.host });
    expect(r.status).toBe(403);
    expect(r.body.toString()).toContain('<Code>SignatureDoesNotMatch</Code>');
  });

  it('keeps the symmetric skew window for header-signed requests (20 minutes old is refused)', async () => {
    const { signS3Request } = await import('./helpers/sigv4-s3-sign');
    const old = new Date(Date.now() - 20 * 60_000)
      .toISOString()
      .replace(/[:-]|\.\d{3}/g, '');
    const headers = signS3Request({
      method: 'GET',
      host: h.host,
      path: P,
      accessKeyId: h.ak,
      secretAccessKey: h.sk,
      extraHeaders: { 'X-Amz-Date': old },
    });
    delete headers.Host;
    delete headers.host;
    const r = await h.raw('GET', P, headers);
    expect(r.status).toBe(403);
    expect(r.body.toString()).toContain('<Code>RequestTimeTooSkewed</Code>');
  });

  describe('presigned URLs from every SDK verify (UNSIGNED-PAYLOAD is the payload hash of a presigned URL)', () => {
    it('boto3 / aws-cli style: no X-Amz-Content-Sha256 in the query', async () => {
      const r = await h.presignedAt('GET', P, { style: 'boto3' });
      expect(r.status).toBe(200);
      expect(r.body.toString()).toBe('hello presign');
    });

    it('JS SDK v3 style: X-Amz-Content-Sha256=UNSIGNED-PAYLOAD in the query', async () => {
      const r = await h.presignedAt('GET', P, { style: 'js' });
      expect(r.status).toBe(200);
    });

    it('editing X-Amz-Content-Sha256 in the query after signing is SignatureDoesNotMatch', async () => {
      const q = presignQuery({
        method: 'GET',
        host: h.host,
        path: P,
        accessKeyId: h.ak,
        secretAccessKey: h.sk,
        style: 'js',
      }).replace(
        'X-Amz-Content-Sha256=UNSIGNED-PAYLOAD',
        'X-Amz-Content-Sha256=' + 'a'.repeat(64),
      );
      const r = await h.raw('GET', `${P}?${q}`, { Host: h.host });
      expect(r.status).toBe(403);
      expect(r.body.toString()).toContain('<Code>SignatureDoesNotMatch</Code>');
    });

    it('boto3 style works with HEAD and a long lifetime signed hours ago', async () => {
      const r = await h.presignedAt('HEAD', P, {
        style: 'boto3',
        signedAt: new Date(Date.now() - 5 * HOUR),
        expires: 86400,
      });
      expect(r.status).toBe(200);
    });
  });
});
