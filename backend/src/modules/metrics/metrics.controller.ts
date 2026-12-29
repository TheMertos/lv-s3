import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { MetricsGauges } from './metrics-gauges.service';
import { MetricsRegistry } from './metrics.registry';
import { mcpMetrics } from '../mcp/mcp-metrics';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Prometheus scrape endpoint on the ADMIN port.
 *  - `METRICS_TOKEN` set: `Authorization: Bearer <token>` is required (compared in constant time). Loopback is
 *    NOT a fallback then.
 *  - `METRICS_TOKEN` unset or empty: only a request whose TCP peer is loopback is served. The peer is read from
 *    the socket, never from `X-Forwarded-For`, which a remote client controls.
 * The body holds counters and gauges only: no keys, buckets, users or credentials.
 */
@ApiExcludeController()
@SkipThrottle()
@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly config: ConfigService,
    private readonly gauges: MetricsGauges,
    private readonly registry: MetricsRegistry,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metrics(@Req() req: Request): Promise<string> {
    this.authorise(req);
    return (
      this.registry.render(await this.gauges.gauges()) + mcpMetrics.render()
    );
  }

  private authorise(req: Request): void {
    const token = this.config.get<string>('METRICS_TOKEN');
    if (token) {
      const header = req.headers.authorization;
      const m =
        typeof header === 'string' ? /^Bearer (.+)$/.exec(header) : null;
      if (!m || !constantTimeEqual(m[1], token)) {
        throw new UnauthorizedException();
      }
      return;
    }
    const peer = req.socket?.remoteAddress;
    if (!peer || !LOOPBACK.has(peer)) throw new ForbiddenException();
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  // timingSafeEqual needs equal lengths; comparing against itself keeps the work independent of the guess
  if (x.length !== y.length) {
    timingSafeEqual(y, y);
    return false;
  }
  return timingSafeEqual(x, y);
}
