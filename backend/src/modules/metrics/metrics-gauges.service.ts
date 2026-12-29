import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as path from 'path';
import { DataSource } from 'typeorm';
import { freeBytesOf } from '../health/health.service';
import type { Gauges } from './metrics.registry';

/** Values that are read at scrape time (not counted per request). A gauge that cannot be read is omitted. */
@Injectable()
export class MetricsGauges {
  constructor(
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
  ) {}

  async gauges(): Promise<Gauges> {
    const out: Gauges = {};
    const root =
      this.config.get<string>('STORAGE_ROOT') ??
      path.join(process.cwd(), 'data', 'storage');
    try {
      out.freeBytes = await freeBytesOf(root);
    } catch {
      /* unknown: leave out */
    }
    try {
      const rows: { n: number | string }[] = await this.dataSource.query(
        "SELECT COUNT(*) AS n FROM multipart_uploads WHERE status = 'in_progress'",
      );
      out.openMultipart = Number(rows[0]?.n ?? 0);
    } catch {
      /* table not present or unreadable: leave out */
    }
    return out;
  }
}
