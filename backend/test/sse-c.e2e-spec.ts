import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * SSE-C (customer-provided keys) cannot be honoured: the client believes ITS key protects the object, so the
 * request is refused instead of being stored unprotected. x-amz-server-side-encryption (AES256 / aws:kms) and
 * x-amz-storage-class are ignored on purpose (encryption is the per-bucket encryptAtRest flag) because default
 * SDK settings send them.
 */
describe('SSE-C is refused, plain SSE and storage class are ignored (e2e)', () => {
  let h: Harness;
  const B = 'ssec-bkt';
  const SSEC = {
    'x-amz-server-side-encryption-customer-algorithm': 'AES256',
    'x-amz-server-side-encryption-customer-key': Buffer.alloc(32, 1).toString(
      'base64',
    ),
    'x-amz-server-side-encryption-customer-key-md5': 'AAAAAAAAAAAAAAAAAAAAAA==',
  };

  beforeAll(async () => {
    h = await startHarness('ssec');
    await h.createBucket(B);
    await h.signed('PUT', `/${B}/existing.txt`, {
      body: Buffer.from('keep me'),
    });
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  const exists = async (k: string) =>
    (await h.signed('HEAD', `/${B}/${k}`)).status === 200;

  it('PUT with SSE-C headers is 501 NotImplemented and stores nothing', async () => {
    const r = await h.signed('PUT', `/${B}/ssec.txt`, {
      body: Buffer.from('secret'),
      headers: SSEC,
    });
    expect(r.status).toBe(501);
    expect(r.body.toString()).toContain('NotImplemented');
    expect(await exists('ssec.txt')).toBe(false);
  });

  it('a PUT over an existing key with SSE-C leaves the old object untouched', async () => {
    const r = await h.signed('PUT', `/${B}/existing.txt`, {
      body: Buffer.from('overwritten'),
      headers: SSEC,
    });
    expect(r.status).toBe(501);
    expect((await h.signed('GET', `/${B}/existing.txt`)).body.toString()).toBe(
      'keep me',
    );
  });

  it('any single SSE-C header is enough to be refused (algorithm only, key only)', async () => {
    for (const name of Object.keys(SSEC)) {
      const r = await h.signed('PUT', `/${B}/partial.txt`, {
        body: Buffer.from('x'),
        headers: { [name]: Object.values(SSEC)[0] },
      });
      expect(r.status).toBe(501);
    }
    expect(await exists('partial.txt')).toBe(false);
  });

  it('CreateMultipartUpload and UploadPart with SSE-C are refused', async () => {
    const init = await h.signed('POST', `/${B}/mp.bin?uploads`, {
      headers: SSEC,
    });
    expect(init.status).toBe(501);
    const ok = await h.signed('POST', `/${B}/mp.bin?uploads`);
    expect(ok.status).toBe(200);
    const uid = /<UploadId>([^<]+)<\/UploadId>/.exec(ok.body.toString())![1];
    const part = await h.signed(
      'PUT',
      `/${B}/mp.bin?partNumber=1&uploadId=${uid}`,
      { body: Buffer.from('p'), headers: SSEC },
    );
    expect(part.status).toBe(501);
  });

  it('CopyObject with SSE-C on the destination or on the source is refused', async () => {
    const dst = await h.signed('PUT', `/${B}/copy1.txt`, {
      headers: { 'x-amz-copy-source': `/${B}/existing.txt`, ...SSEC },
    });
    expect(dst.status).toBe(501);
    const src = await h.signed('PUT', `/${B}/copy2.txt`, {
      headers: {
        'x-amz-copy-source': `/${B}/existing.txt`,
        'x-amz-copy-source-server-side-encryption-customer-algorithm': 'AES256',
      },
    });
    expect(src.status).toBe(501);
    expect(await exists('copy1.txt')).toBe(false);
    expect(await exists('copy2.txt')).toBe(false);
  });

  it('GET and HEAD with SSE-C headers are refused too (a client must not think a key was used to read)', async () => {
    expect(
      (await h.signed('GET', `/${B}/existing.txt`, { headers: SSEC })).status,
    ).toBe(501);
    expect(
      (await h.signed('HEAD', `/${B}/existing.txt`, { headers: SSEC })).status,
    ).toBe(501);
  });

  it('x-amz-server-side-encryption and x-amz-storage-class are accepted and ignored, and not echoed', async () => {
    const r = await h.signed('PUT', `/${B}/plain-sse.txt`, {
      body: Buffer.from('fine'),
      headers: {
        'x-amz-server-side-encryption': 'AES256',
        'x-amz-storage-class': 'STANDARD_IA',
      },
    });
    expect(r.status).toBe(200);
    expect(r.headers['x-amz-server-side-encryption']).toBeUndefined();
    const head = await h.signed('HEAD', `/${B}/plain-sse.txt`);
    expect(head.headers['x-amz-server-side-encryption']).toBeUndefined();
    expect(head.headers['x-amz-storage-class']).toBeUndefined();
  });

  it('an unauthenticated request with SSE-C headers is still an authentication error, not a feature probe', async () => {
    const r = await h.raw('PUT', `/${B}/anon.txt`, SSEC, Buffer.from('x'));
    expect(r.status).toBe(403);
  });
});
