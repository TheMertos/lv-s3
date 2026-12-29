import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { HealthService } from './health.service';

/**
 * Probes on the S3 port for the kubelet and the ingress: `GET|HEAD /health` (liveness) and `/health/ready`
 * (readiness, 503 while the process drains or storage/database are unhealthy).
 *
 * Runs BEFORE signature verification, so it must be impossible to confuse with a request for a bucket named
 * `health`. It therefore answers only a request that is plainly a probe:
 *   - method GET or HEAD,
 *   - the exact path `/health` or `/health/ready`,
 *   - no query string at all,
 *   - no `Authorization` header.
 * Everything else (a signed listing of the bucket `health`, a presigned URL, `/health/some-key`) is passed on
 * untouched to the S3 handler. Nothing here reads object data.
 */
@Injectable()
export class S3HealthMiddleware implements NestMiddleware {
  constructor(private readonly health: HealthService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    if (!isProbe(req)) return next();
    const send = (status: number, body: unknown) => {
      res
        .status(status)
        .set('Cache-Control', 'no-store')
        .set('X-Content-Type-Options', 'nosniff')
        .type('application/json');
      if (req.method === 'HEAD') res.end();
      else res.send(JSON.stringify(body));
    };
    if (req.path === '/health') return send(200, { ok: true });
    this.health.readiness().then(
      (r) => send(r.ok ? 200 : 503, r),
      () => send(503, { ok: false }),
    );
  }
}

export function isProbe(req: Request): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (req.path !== '/health' && req.path !== '/health/ready') return false;
  if (req.originalUrl.includes('?')) return false;
  if (req.headers.authorization) return false;
  return true;
}
