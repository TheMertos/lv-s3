import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs/promises';
import * as path from 'path';
import { StorageService } from '../storage/storage.service';
import { isDraining } from '../../common/draining';

type ReadinessCheck = { ok: boolean; error?: string; freeBytes?: number };

/** Below this much free space on the volume the instance reports not ready (default 256 MiB). */
const DEFAULT_MIN_FREE_BYTES = 256 * 1024 * 1024;

/** Free bytes of the volume holding `dir`, or rejects when the platform cannot tell. */
export async function freeBytesOf(dir: string): Promise<number> {
  const s = await fs.statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/**
 * Performs dependency readiness checks. The answer is served WITHOUT authentication on the S3 port, so it
 * carries fixed messages only: never an exception text, which would contain absolute paths or SQL.
 */
@Injectable()
export class HealthService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Reads the free bytes of a volume. A plain property, not a constructor parameter: Nest would try to inject a
   * function-typed parameter as a provider and the application would fail to start. Tests assign it.
   */
  freeBytes: (dir: string) => Promise<number> = freeBytesOf;

  /**
   * Checks database connectivity, storage root writability and free space.
   */
  async readiness(): Promise<{
    ok: boolean;
    draining?: boolean;
    checks: { database: ReadinessCheck; storage: ReadinessCheck };
  }> {
    const database = await this.checkDatabase();
    const storage = await this.checkStorage();
    const draining = isDraining();
    return {
      // Not ready while shutting down even if everything is healthy: traffic must stop first.
      ok: database.ok && storage.ok && !draining,
      ...(draining ? { draining: true } : {}),
      checks: { database, storage },
    };
  }

  /**
   * Runs a simple query against the database.
   */
  private async checkDatabase(): Promise<ReadinessCheck> {
    try {
      await this.dataSource.query('SELECT 1');
      return { ok: true };
    } catch {
      return { ok: false, error: 'database not reachable' };
    }
  }

  /**
   * Writes and deletes a probe file in the storage root, then checks the free space of its volume.
   */
  private async checkStorage(): Promise<ReadinessCheck> {
    const root =
      this.config.get<string>('STORAGE_ROOT') ??
      path.join(process.cwd(), 'data', 'storage');
    const probe = path.join(root, '.lv-s3-readiness-probe');
    try {
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(probe, 'ok', 'utf8');
      await fs.unlink(probe);
    } catch {
      try {
        await fs.unlink(probe);
      } catch {
        /* ignore cleanup failure */
      }
      return { ok: false, error: 'storage not writable' };
    }

    let free: number | undefined;
    try {
      free = await this.freeBytes(root);
    } catch {
      // An unknown is not an outage: a platform that cannot report free space must not take the service down.
      return { ok: true };
    }
    const min = this.minFreeBytes();
    if (min > 0 && free < min) {
      return {
        ok: false,
        error: 'free space below threshold',
        freeBytes: free,
      };
    }
    return { ok: true, freeBytes: free };
  }

  /** `MIN_FREE_BYTES`: non-negative integer; 0 disables the check; anything else keeps the default. */
  private minFreeBytes(): number {
    const raw = this.config.get<string>('MIN_FREE_BYTES');
    if (raw === undefined || raw === '') return DEFAULT_MIN_FREE_BYTES;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_MIN_FREE_BYTES;
  }
}
