import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MultipartService } from '../multipart/multipart.service';
import { StorageService } from '../storage/storage.service';
import { cleanupStrayFiles } from './stray-files';

export type MaintenanceResult =
  | { skipped: true }
  | {
      skipped?: false;
      abortedUploads: number;
      removedFiles: number;
      removedDirs: number;
      bytes: number;
      errors: string[];
    };

const HOUR_MS = 3_600_000;

/**
 * Periodic housekeeping of the S3 process: aborts abandoned multipart uploads (an interrupted
 * `aws s3 cp` of a large file otherwise keeps its parts forever) and removes temp files and part
 * directories that a crash left behind. Single-flight, each step isolated from the other's failure.
 *
 *  MAINTENANCE_ENABLED                  default true (set false to disable)
 *  MAINTENANCE_INTERVAL_MS              default 3600000 (min 60000)
 *  MAINTENANCE_MULTIPART_MAX_AGE_DAYS   default 7
 *  MAINTENANCE_STRAY_MAX_AGE_HOURS      default 24 (min 1: a temp file may be a slow upload still running)
 */
@Injectable()
export class MaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaintenanceService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly config: ConfigService,
    private readonly storage: StorageService,
    private readonly multipart: MultipartService,
  ) {}

  onModuleInit(): void {
    if (this.config.get<string>('MAINTENANCE_ENABLED') === 'false') return;
    const interval = Math.max(
      this.positive('MAINTENANCE_INTERVAL_MS', HOUR_MS),
      60_000,
    );
    this.timer = setInterval(() => {
      void this.runOnce().catch((e) => this.logger.error(String(e)));
    }, interval);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<MaintenanceResult> {
    if (this.running) return { skipped: true };
    this.running = true;
    const errors: string[] = [];
    let abortedUploads = 0;
    let stray = { removed: 0, removedDirs: 0, bytes: 0 };
    try {
      try {
        abortedUploads = await this.multipart.abortOlderThan(
          this.positive('MAINTENANCE_MULTIPART_MAX_AGE_DAYS', 7),
        );
      } catch (e) {
        errors.push('abort-multipart');
        this.logger.error(`abort stale multipart uploads failed: ${String(e)}`);
      }
      try {
        const known = await this.multipart.knownUploadIds();
        stray = await cleanupStrayFiles(this.storage.getRoot(), {
          maxAgeMs:
            Math.max(this.positive('MAINTENANCE_STRAY_MAX_AGE_HOURS', 24), 1) *
            HOUR_MS,
          isKnownUpload: (id) => known.has(id),
        });
      } catch (e) {
        errors.push('stray-files');
        this.logger.error(`stray file cleanup failed: ${String(e)}`);
      }
      if (abortedUploads || stray.removed || stray.removedDirs) {
        this.logger.log(
          `maintenance: aborted ${abortedUploads} stale uploads, removed ${stray.removed} stray files and ${stray.removedDirs} orphan part directories (${stray.bytes} bytes)`,
        );
      }
      return {
        abortedUploads,
        removedFiles: stray.removed,
        removedDirs: stray.removedDirs,
        bytes: stray.bytes,
        errors,
      };
    } finally {
      this.running = false;
    }
  }

  /** Positive number from configuration; anything else falls back to the default. */
  private positive(key: string, fallback: number): number {
    const raw = this.config.get<string>(key);
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }
}
