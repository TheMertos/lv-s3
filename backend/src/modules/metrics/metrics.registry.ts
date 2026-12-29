/**
 * Minimal Prometheus registry. Label values are drawn from fixed sets only (an allow-list of HTTP methods and
 * the status class), so request content can never grow the number of series. Nothing here knows about keys,
 * buckets or credentials.
 */
const METHODS = new Set(['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'OPTIONS']);

export type Gauges = {
  freeBytes?: number;
  openMultipart?: number;
};

export class MetricsRegistry {
  private readonly requests = new Map<string, number>();
  private bytesIn = 0;
  private bytesOut = 0;
  private inFlight = 0;

  recordRequest(method: string, status: number, bytesOut: number): void {
    const m = METHODS.has(method) ? method : 'OTHER';
    const cls = `${Math.min(Math.max(Math.floor(status / 100), 1), 5)}xx`;
    const k = `${m}|${cls}`;
    this.requests.set(k, (this.requests.get(k) ?? 0) + 1);
    if (Number.isFinite(bytesOut) && bytesOut > 0) this.bytesOut += bytesOut;
  }

  recordBytesIn(n: number): void {
    if (Number.isFinite(n) && n > 0) this.bytesIn += n;
  }

  inFlightStart(): void {
    this.inFlight++;
  }

  inFlightEnd(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  render(g: Gauges): string {
    const out: string[] = [];
    out.push(
      '# HELP lvs3_requests_total S3 requests by method and status class.',
    );
    out.push('# TYPE lvs3_requests_total counter');
    for (const [k, v] of [...this.requests.entries()].sort()) {
      const [method, cls] = k.split('|');
      out.push(`lvs3_requests_total{method="${method}",class="${cls}"} ${v}`);
    }
    out.push('# HELP lvs3_bytes_in_total Request body bytes received.');
    out.push('# TYPE lvs3_bytes_in_total counter');
    out.push(`lvs3_bytes_in_total ${this.bytesIn}`);
    out.push('# HELP lvs3_bytes_out_total Response body bytes announced.');
    out.push('# TYPE lvs3_bytes_out_total counter');
    out.push(`lvs3_bytes_out_total ${this.bytesOut}`);
    out.push('# HELP lvs3_in_flight_requests Requests being served now.');
    out.push('# TYPE lvs3_in_flight_requests gauge');
    out.push(`lvs3_in_flight_requests ${this.inFlight}`);
    if (g.freeBytes !== undefined) {
      out.push(
        '# HELP lvs3_storage_free_bytes Free bytes of the storage volume.',
      );
      out.push('# TYPE lvs3_storage_free_bytes gauge');
      out.push(`lvs3_storage_free_bytes ${g.freeBytes}`);
    }
    if (g.openMultipart !== undefined) {
      out.push(
        '# HELP lvs3_multipart_open_uploads Multipart uploads in progress.',
      );
      out.push('# TYPE lvs3_multipart_open_uploads gauge');
      out.push(`lvs3_multipart_open_uploads ${g.openMultipart}`);
    }
    return out.join('\n') + '\n';
  }
}

/** One registry per process: the S3 app records, the admin app serves it. */
export const metrics = new MetricsRegistry();
