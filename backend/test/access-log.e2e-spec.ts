import { startHarness, type Harness } from './helpers/s3-harness';
import { presignQuery, signS3Request } from './helpers/sigv4-s3-sign';
import { setAccessLogSink } from '../src/modules/s3-api/access-log.middleware';

/**
 * What an operator's log collector would really receive from the real stack. Captures process.stdout, which is
 * where the access log goes, while genuine signed, presigned and failing requests are made.
 */
describe('Access log through the real S3 stack (e2e)', () => {
  let h: Harness;
  let captured: string[] = [];

  beforeAll(async () => {
    h = await startHarness('accesslog');
    await h.createBucket('log-bkt');
    await h.signed('PUT', '/log-bkt/doc.pdf', {
      body: Buffer.from('%PDF-1.4 test'),
    });
  }, 120000);
  afterAll(async () => {
    setAccessLogSink(null);
    await h.close();
  });

  beforeEach(() => {
    captured = [];
    setAccessLogSink((line) => captured.push(line + '\n'));
  });

  const accessLines = () =>
    captured
      .join('')
      .split('\n')
      .filter((l) => l.startsWith('{"msg":"access"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  const everything = () => captured.join('');
  const settle = () => new Promise((r) => setTimeout(r, 50));

  it('the middleware is active in the real app: every S3 answer carries a generated x-amz-request-id', async () => {
    const r = await h.signed('GET', '/log-bkt/doc.pdf');
    expect(String(r.headers['x-amz-request-id'])).toMatch(/^[0-9A-F]{16}$/);
  });

  it('a signed GET produces exactly one access line, found by the id the client received in x-amz-request-id', async () => {
    const r = await h.signed('GET', '/log-bkt/doc.pdf');
    await settle();
    const id = r.headers['x-amz-request-id'];
    expect(id).toBeDefined();
    const mine = accessLines().filter((l) => l.id === id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      method: 'GET',
      path: '/log-bkt/doc.pdf',
      status: 200,
      bytes: 13,
      ip: '127.0.0.1',
    });
    expect(typeof mine[0].ms).toBe('number');
  });

  it('a presigned GET logs the path only: no X-Amz-* value, no signature, no access key anywhere in the output', async () => {
    const q = presignQuery({
      method: 'GET',
      host: h.host,
      path: '/log-bkt/doc.pdf',
      accessKeyId: h.ak,
      secretAccessKey: h.sk,
      expires: 300,
    });
    const params = new URLSearchParams(q);
    const sig = params.get('X-Amz-Signature')!;
    const cred = params.get('X-Amz-Credential')!;
    const res = await h.raw('GET', `/log-bkt/doc.pdf?${q}`, { Host: h.host });
    expect(res.status).toBe(200);
    await settle();
    const out = everything();
    expect(sig.length).toBeGreaterThan(20);
    expect(out).not.toContain(sig);
    expect(out).not.toContain(cred);
    expect(out).not.toContain(h.ak);
    expect(out).not.toContain('X-Amz-');
    expect(
      accessLines().some(
        (l) => l.path === '/log-bkt/doc.pdf' && l.status === 200,
      ),
    ).toBe(true);
  });

  it('a request with a WRONG signature is logged with its status, and neither the supplied nor the expected signature appears', async () => {
    const good = signS3Request({
      method: 'GET',
      host: h.host,
      path: '/log-bkt/doc.pdf',
      accessKeyId: h.ak,
      secretAccessKey: h.sk,
    });
    const auth = good['authorization'] ?? good['Authorization'];
    const sig = /Signature=([0-9a-f]{64})/.exec(auth)![1];
    const forged = auth.replace(sig, 'f'.repeat(64));
    const res = await h.raw('GET', '/log-bkt/doc.pdf', {
      ...good,
      authorization: forged,
    });
    expect(res.status).toBe(403);
    await settle();
    const out = everything();
    expect(out).not.toContain('f'.repeat(64));
    expect(out).not.toContain(sig);
    expect(out).not.toContain(h.sk);
    expect(accessLines().some((l) => l.status === 403)).toBe(true);
  });

  it('the secret key and the master key never appear, including in warnings from the signature middleware', async () => {
    await h.raw(
      'GET',
      '/log-bkt/doc.pdf?X-Amz-Signature=00&X-Amz-Credential=x&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60&X-Amz-SignedHeaders=host&X-Amz-Algorithm=AWS4-HMAC-SHA256',
    );
    await settle();
    const out = everything();
    expect(out).not.toContain(h.sk);
    expect(out).not.toContain(
      '0123456789abcdef0123456789abcdef0123456789abcdef',
    );
  });

  it('a hostile key with a newline cannot forge an extra access record', async () => {
    await h.raw(
      'GET',
      '/log-bkt/evil%0A%7B%22msg%22%3A%22access%22%2C%22status%22%3A200%2C%22forged%22%3Atrue%7D',
    );
    await settle();
    expect(accessLines().some((l) => l.forged === true)).toBe(false);
    for (const line of captured
      .join('')
      .split('\n')
      .filter((l) => l.startsWith('{'))) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('probes are not logged, and the log never includes request bodies', async () => {
    await h.raw('GET', '/health');
    await h.signed('PUT', '/log-bkt/secret-body.txt', {
      body: Buffer.from('TOP-SECRET-BODY-CONTENT'),
    });
    await settle();
    expect(accessLines().some((l) => l.path === '/health')).toBe(false);
    expect(everything()).not.toContain('TOP-SECRET-BODY-CONTENT');
  });
});
