import * as request from 'supertest';
import { startHarness, type Harness } from './helpers/s3-harness';

/** /metrics on the admin port through the real stack: access rule, counters from real S3 traffic, no secrets. */
describe('Metrics (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    process.env.METRICS_TOKEN = 'e2e-metrics-token-value';
    h = await startHarness('metrics');
    await h.createBucket('metrics-bkt');
  }, 120000);
  afterAll(async () => {
    delete process.env.METRICS_TOKEN;
    await h.close();
  });

  const scrape = (auth?: string) => {
    const r = request(h.adminApp.getHttpServer()).get('/metrics');
    return auth ? r.set('Authorization', auth) : r;
  };

  it('is refused without the token', async () => {
    expect((await scrape()).status).toBe(401);
    expect((await scrape('Bearer wrong')).status).toBe(401);
  });

  it('is served with the token as Prometheus text, no-store', async () => {
    const r = await scrape('Bearer e2e-metrics-token-value');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/plain/);
    expect(r.headers['cache-control']).toMatch(/no-store/);
    expect(r.text).toContain('# TYPE lvs3_requests_total counter');
  });

  it('counts real S3 requests: a PUT and a GET raise lvs3_requests_total', async () => {
    const count = async (method: string, cls: string) => {
      const r = await scrape('Bearer e2e-metrics-token-value');
      const m = new RegExp(
        `lvs3_requests_total\\{method="${method}",class="${cls}"\\} (\\d+)`,
      ).exec(r.text);
      return m ? Number(m[1]) : 0;
    };
    const putBefore = await count('PUT', '2xx');
    const getBefore = await count('GET', '2xx');
    await h.signed('PUT', '/metrics-bkt/m.txt', {
      body: Buffer.from('hello metrics'),
    });
    await h.signed('GET', '/metrics-bkt/m.txt');
    await new Promise((r) => setTimeout(r, 50));
    expect(await count('PUT', '2xx')).toBe(putBefore + 1);
    expect(await count('GET', '2xx')).toBe(getBefore + 1);
  });

  it('counts failures by class', async () => {
    const before = /lvs3_requests_total\{method="GET",class="4xx"\} (\d+)/.exec(
      (await scrape('Bearer e2e-metrics-token-value')).text,
    );
    await h.signed('GET', '/metrics-bkt/does-not-exist');
    await new Promise((r) => setTimeout(r, 50));
    const after = /lvs3_requests_total\{method="GET",class="4xx"\} (\d+)/.exec(
      (await scrape('Bearer e2e-metrics-token-value')).text,
    );
    expect(Number(after![1])).toBe(Number(before?.[1] ?? 0) + 1);
  });

  it('reports free bytes and open multipart uploads read at scrape time', async () => {
    await h.signed('POST', '/metrics-bkt/mp.bin?uploads');
    const r = await scrape('Bearer e2e-metrics-token-value');
    expect(r.text).toMatch(/lvs3_storage_free_bytes \d+/);
    const m = /lvs3_multipart_open_uploads (\d+)/.exec(r.text);
    expect(Number(m![1])).toBeGreaterThanOrEqual(1);
  });

  it('contains no bucket name, key, access key or secret', async () => {
    const r = await scrape('Bearer e2e-metrics-token-value');
    for (const secret of [
      'metrics-bkt',
      'm.txt',
      h.ak,
      h.sk,
      'e2e-metrics-token-value',
    ]) {
      expect(r.text).not.toContain(secret);
    }
  });

  it('health probes do not move the counters', async () => {
    const total = async () => {
      const r = await scrape('Bearer e2e-metrics-token-value');
      return [...r.text.matchAll(/lvs3_requests_total\{[^}]*\} (\d+)/g)].reduce(
        (a, m) => a + Number(m[1]),
        0,
      );
    };
    const before = await total();
    await h.raw('GET', '/health');
    await h.raw('GET', '/health/ready');
    await new Promise((r) => setTimeout(r, 50));
    expect(await total()).toBe(before);
  });
});
