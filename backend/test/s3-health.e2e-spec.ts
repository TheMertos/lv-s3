import { startHarness, type Harness } from './helpers/s3-harness';
import { setDraining } from '../src/common/draining';

/** Plain, unsigned request to the S3 port (what the kubelet and Traefik do). */
const rawGet = async (h: Harness, path: string, method = 'GET') => {
  const r = await h.raw(method, path);
  return { status: r.status, headers: r.headers, body: r.body.toString() };
};

describe('Health and hardening on the S3 port (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness('s3health');
  }, 120000);
  afterAll(async () => {
    setDraining(false);
    await h.close();
  });
  afterEach(() => setDraining(false));

  it('GET /health answers 200 {ok:true} without credentials', async () => {
    const r = await rawGet(h, '/health');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true });
    expect(r.headers['cache-control']).toMatch(/no-store/);
  });

  it('HEAD /health works too (some probes use HEAD)', async () => {
    expect((await rawGet(h, '/health', 'HEAD')).status).toBe(200);
  });

  it('GET /health/ready is 200 when healthy and carries the checks', async () => {
    const r = await rawGet(h, '/health/ready');
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.ok).toBe(true);
    expect(body.checks.storage.ok).toBe(true);
    expect(body.checks.database.ok).toBe(true);
  });

  it('readiness is 503 while draining, but liveness /health stays 200', async () => {
    setDraining(true);
    const ready = await rawGet(h, '/health/ready');
    expect(ready.status).toBe(503);
    expect(JSON.parse(ready.body).draining).toBe(true);
    expect((await rawGet(h, '/health')).status).toBe(200);
  });

  it('does not leak paths or error text', async () => {
    const r = await rawGet(h, '/health/ready');
    expect(r.body).not.toContain(h.storageRoot);
  });

  it('a bucket named "health" is still reached with a key path (no shadowing)', async () => {
    await h.createBucket('health');
    await h.signed('PUT', '/health/some-key.txt', {
      body: Buffer.from('inside bucket health'),
    });
    const got = await h.signed('GET', '/health/some-key.txt');
    expect(got.status).toBe(200);
    expect(got.body.toString()).toBe('inside bucket health');
    // and listing it still works (signed request to the bucket itself)
    const list = await h.signed('GET', '/health?list-type=2');
    expect(list.status).toBe(200);
    expect(list.body.toString()).toContain('some-key.txt');
  });

  it('an unsigned request to a path below /health that is not a probe is still refused like any anonymous request', async () => {
    const r = await rawGet(h, '/health/some-key.txt');
    expect([403, 404]).toContain(r.status);
  });

  it('S3 error responses carry nosniff and no-store', async () => {
    const r = await h.signed('GET', '/health/does-not-exist.txt');
    expect(r.status).toBe(404);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toMatch(/no-store/);
  });

  describe('object responses are NOT given the no-store default of error/list responses', () => {
    const KEY = 'cache/plain.bin';
    beforeAll(async () => {
      await h.createBucket('cache-bkt');
      await h.signed('PUT', `/cache-bkt/${KEY}`, {
        body: Buffer.from('payload'),
      });
    });

    it('GET of a private object without a stored Cache-Control keeps its revalidation default, never no-store', async () => {
      const r = await h.signed('GET', `/cache-bkt/${KEY}`);
      expect(r.status).toBe(200);
      expect(r.headers['cache-control']).toBe(
        'private, max-age=0, must-revalidate',
      );
      expect(r.headers['cache-control']).not.toMatch(/no-store/);
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    });

    it('HEAD behaves the same as GET', async () => {
      const r = await h.signed('HEAD', `/cache-bkt/${KEY}`);
      expect(r.headers['cache-control']).toBe(
        'private, max-age=0, must-revalidate',
      );
    });

    it('a stored Cache-Control is returned as stored', async () => {
      await h.signed('PUT', '/cache-bkt/cache/stored.bin', {
        body: Buffer.from('x'),
        headers: { 'cache-control': 'public, max-age=86400' },
      });
      const r = await h.signed('GET', '/cache-bkt/cache/stored.bin');
      expect(r.headers['cache-control']).toBe('public, max-age=86400');
    });

    it('a 304 and a ranged 206 do not turn into no-store either', async () => {
      const first = await h.signed('GET', `/cache-bkt/${KEY}`);
      const etag = first.headers.etag as string;
      const nm = await h.signed('GET', `/cache-bkt/${KEY}`, {
        headers: { 'if-none-match': etag },
      });
      expect(nm.status).toBe(304);
      expect(nm.headers['cache-control']).not.toMatch(/no-store/);
      const part = await h.signed('GET', `/cache-bkt/${KEY}`, {
        headers: { range: 'bytes=0-2' },
      });
      expect(part.status).toBe(206);
      expect(part.headers['cache-control']).toBe(
        'private, max-age=0, must-revalidate',
      );
    });
  });

  it('listing responses carry nosniff and no-store', async () => {
    const r = await h.signed('GET', '/health?list-type=2');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toMatch(/no-store/);
  });
});
