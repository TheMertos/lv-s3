import { MetricsRegistry } from './metrics.registry';

describe('MetricsRegistry', () => {
  let m: MetricsRegistry;
  beforeEach(() => {
    m = new MetricsRegistry();
  });

  it('counts requests by method and status class, never by path', () => {
    m.recordRequest('GET', 200, 100);
    m.recordRequest('GET', 206, 10);
    m.recordRequest('PUT', 200, 5);
    m.recordRequest('GET', 404, 0);
    const text = m.render({ freeBytes: 1, openMultipart: 0 });
    expect(text).toContain('lvs3_requests_total{method="GET",class="2xx"} 2');
    expect(text).toContain('lvs3_requests_total{method="PUT",class="2xx"} 1');
    expect(text).toContain('lvs3_requests_total{method="GET",class="4xx"} 1');
  });

  it('collapses unknown methods into OTHER so a client cannot create unbounded label values', () => {
    for (let i = 0; i < 500; i++) m.recordRequest(`M${i}`, 200, 0);
    const text = m.render({});
    expect(text).toContain('method="OTHER"');
    expect((text.match(/lvs3_requests_total\{/g) ?? []).length).toBeLessThan(
      10,
    );
  });

  it('keeps byte counters by direction', () => {
    m.recordRequest('GET', 200, 1000);
    m.recordBytesIn(300);
    const text = m.render({});
    expect(text).toContain('lvs3_bytes_out_total 1000');
    expect(text).toContain('lvs3_bytes_in_total 300');
  });

  it('tracks in-flight requests up and down and never below zero', () => {
    m.inFlightStart();
    m.inFlightStart();
    m.inFlightEnd();
    expect(m.render({})).toContain('lvs3_in_flight_requests 1');
    m.inFlightEnd();
    m.inFlightEnd();
    expect(m.render({})).toContain('lvs3_in_flight_requests 0');
  });

  it('renders gauges handed in at scrape time', () => {
    const text = m.render({ freeBytes: 12345, openMultipart: 7 });
    expect(text).toContain('lvs3_storage_free_bytes 12345');
    expect(text).toContain('lvs3_multipart_open_uploads 7');
  });

  it('omits a gauge that is unknown instead of reporting a misleading zero', () => {
    const text = m.render({});
    expect(text).not.toContain('lvs3_storage_free_bytes');
    expect(text).not.toContain('lvs3_multipart_open_uploads');
  });

  it('is valid Prometheus text: HELP and TYPE lines, one sample per line, trailing newline', () => {
    m.recordRequest('GET', 200, 1);
    const text = m.render({ freeBytes: 1, openMultipart: 1 });
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toMatch(/# HELP lvs3_requests_total /);
    expect(text).toMatch(/# TYPE lvs3_requests_total counter/);
    expect(text).toMatch(/# TYPE lvs3_in_flight_requests gauge/);
    for (const line of text
      .split('\n')
      .filter((l) => l && !l.startsWith('#'))) {
      expect(line).toMatch(/^[a-z_0-9]+(\{[^}]*\})? -?[0-9.]+$/);
    }
  });

  it('never contains anything that looks like a key, bucket or credential', () => {
    m.recordRequest('GET', 200, 1);
    const text = m.render({ freeBytes: 1, openMultipart: 1 });
    expect(text).not.toMatch(/bucket|key=|AKIA|secret|signature/i);
  });
});
