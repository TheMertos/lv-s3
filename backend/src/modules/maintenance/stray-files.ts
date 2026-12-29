import * as fs from 'fs/promises';
import * as path from 'path';

/**
 * Exactly the grammar produced by `uniqueSiblingTempPath`: `.<basename>.lv-s3-<purpose>-<32 hex>.tmp`.
 * Being strict is the point: this module deletes files from user storage, so anything that does not match
 * character for character is left alone, however old it is.
 */
const TEMP_NAME = /^\..+\.lv-s3-[a-z]+-[0-9a-f]{32}\.tmp$/;

export function isLvS3TempName(name: string): boolean {
  // a second leading dot would mean the "basename" itself started with a dot-dot: never one of ours
  return TEMP_NAME.test(name) && !name.startsWith('..');
}

export type StrayCleanupOptions = {
  /** Only files/directories whose newest modification is older than this are removed. */
  maxAgeMs: number;
  /** True for multipart upload ids that still have a database row (their directories are kept). */
  isKnownUpload?: (uploadId: string) => boolean;
  now?: () => number;
};

export type StrayCleanupResult = {
  removed: number;
  removedDirs: number;
  bytes: number;
};

/**
 * Removes (1) stray temp files a crashed upload left next to objects and (2) multipart part directories that no
 * database row refers to. Regular files only, symlinks are never followed, `.lv-s3` metadata is never touched
 * (except the multipart staging area, handled separately), and nothing young is removed.
 */
export async function cleanupStrayFiles(
  storageRoot: string,
  opts: StrayCleanupOptions,
): Promise<StrayCleanupResult> {
  const now = (opts.now ?? Date.now)();
  const cutoff = now - opts.maxAgeMs;
  const result: StrayCleanupResult = { removed: 0, removedDirs: 0, bytes: 0 };

  let buckets: import('fs').Dirent[];
  try {
    buckets = await fs.readdir(storageRoot, { withFileTypes: true });
  } catch {
    return result;
  }

  const walk = async (dir: string): Promise<void> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue; // never follow, never delete through a link
      if (e.isDirectory()) {
        if (e.name === '.lv-s3') continue; // sidecar metadata and staging live here
        await walk(full);
        continue;
      }
      if (!e.isFile() || !isLvS3TempName(e.name)) continue;
      try {
        const st = await fs.lstat(full);
        if (!st.isFile() || st.mtimeMs > cutoff) continue;
        await fs.unlink(full);
        result.removed++;
        result.bytes += st.size;
      } catch {
        /* vanished or in use: leave it */
      }
    }
  };

  for (const b of buckets) {
    if (b.isDirectory() && !b.isSymbolicLink() && b.name !== '.lv-s3') {
      await walk(path.join(storageRoot, b.name));
    }
  }

  // multipart staging: <root>/.lv-s3/multipart/<uploadId>/<n>.part
  const staging = path.join(storageRoot, '.lv-s3', 'multipart');
  let uploads: import('fs').Dirent[] = [];
  try {
    uploads = await fs.readdir(staging, { withFileTypes: true });
  } catch {
    /* none */
  }
  for (const u of uploads) {
    if (!u.isDirectory() || u.isSymbolicLink()) continue;
    if (opts.isKnownUpload?.(u.name)) continue;
    const dir = path.join(staging, u.name);
    const newest = await newestMtime(dir);
    if (newest === undefined || newest > cutoff) continue;
    await fs.rm(dir, { recursive: true, force: true });
    result.removedDirs++;
  }
  return result;
}

/** Newest modification time of a directory and everything below it (not following links). */
async function newestMtime(dir: string): Promise<number | undefined> {
  let newest: number | undefined;
  const visit = async (d: string): Promise<void> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    const self = await fs.lstat(d).catch(() => undefined);
    if (self) newest = Math.max(newest ?? 0, self.mtimeMs);
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) await visit(p);
      else {
        const st = await fs.lstat(p).catch(() => undefined);
        if (st) newest = Math.max(newest ?? 0, st.mtimeMs);
      }
    }
  };
  await visit(dir);
  return newest;
}
