import { Injectable, NestMiddleware } from '@nestjs/common';
import { randomBytes } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { metrics } from '../metrics/metrics.registry';

export type AccessRecord = {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  bytes: number;
  ip: string;
  requestId: string;
  aborted?: boolean;
};

const MAX_PATH = 1024;

/**
 * One JSON object per line. `JSON.stringify` escapes control characters, so a hostile key containing a newline
 * cannot start a second log record. Only fields listed here are ever written: no headers, no query string, no
 * body, no user agent, nothing that can carry a credential or a signature.
 */
export function formatAccessLine(r: AccessRecord): string {
  return JSON.stringify({
    msg: 'access',
    method: r.method,
    path: r.path.length > MAX_PATH ? r.path.slice(0, MAX_PATH) : r.path,
    status: r.status,
    ms: Math.round(r.durationMs),
    bytes: r.bytes,
    ip: r.ip,
    id: r.requestId,
    ...(r.aborted ? { aborted: true } : {}),
  });
}

/** 16 upper-case hex characters, S3-style request id. Generated here, never taken from the client. */
function newRequestId(): string {
  return randomBytes(8).toString('hex').toUpperCase();
}

export type AccessLogSink = (line: string) => void;

const stdoutSink: AccessLogSink = (l) => process.stdout.write(l + '\n');

/**
 * The destination of access lines is process wide and read at the moment a line is written, so it does not
 * matter which instance of the middleware Nest created for which route. Production uses stdout (collected by the
 * container runtime); tests replace it to capture exactly what would be written.
 */
let currentSink: AccessLogSink = stdoutSink;

export function setAccessLogSink(sink: AccessLogSink | null): void {
  currentSink = sink ?? stdoutSink;
}

@Injectable()
export class AccessLogMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const id = newRequestId();
    res.setHeader('x-amz-request-id', id);
    // probes are called every few seconds by the kubelet: logging them only buries the real traffic
    if (req.path === '/health' || req.path === '/health/ready') return next();

    const started = process.hrtime.bigint();
    let done = false;
    metrics.inFlightStart();
    const inBytes = Number(req.headers['content-length']);
    if (Number.isFinite(inBytes)) metrics.recordBytesIn(inBytes);
    const record = (aborted: boolean) => {
      if (done) return;
      done = true;
      metrics.inFlightEnd();
      try {
        const len = Number(res.getHeader('content-length'));
        metrics.recordRequest(
          req.method,
          res.statusCode,
          Number.isFinite(len) ? len : 0,
        );
        currentSink(
          formatAccessLine({
            method: req.method,
            // `path` is the URL without its query string: presigned URLs carry the signature there
            path: req.path,
            status: res.statusCode,
            durationMs: Number(process.hrtime.bigint() - started) / 1e6,
            bytes: Number.isFinite(len) ? len : 0,
            ip: req.ip ?? '',
            requestId: id,
            aborted,
          }),
        );
      } catch {
        /* logging must never break a request */
      }
    };
    res.once('finish', () => record(false));
    res.once('close', () => record(true));
    next();
  }
}
