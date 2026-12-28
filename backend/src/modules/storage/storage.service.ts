import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { uniqueSiblingTempPath } from '../../common/atomic-file';
import {
  AT_REST_MAGIC,
  deriveAtRestKeys,
  isSealedBlobPrefix,
  logicalSizeFromSealedPrefix,
  openVerifiedPlaintextReadStream,
  sealPlaintextFileToSealedFile,
} from '../../common/object-at-rest';
import { md5HexOfFile } from '../../common/file-md5';
import { streamToFile } from '../../common/stream-to-file';
import { STREAM_UPLOAD_VALIDATION } from '../../common/upload-validation';
import { MalwareGate } from '../malware/malware-gate.service';
import { walkBucketObjects } from './list-objects.util';
import type { ByteRange } from '../../common/http-object';

/** Hidden config per bucket (not exposed as S3 object). */
export const BUCKET_META_FILENAME = '.lv-s3-bucket.json';

export type BucketLifecycleRule = {
  id: string;
  enabled: boolean;
  prefix?: string;
  expirationDays?: number;
  abortMultipartAfterDays?: number;
};

/** Hidden per-bucket folder for object metadata sidecars (never an S3 key, never listed). */
export const OBJECT_META_DIR = '.lv-s3';

/**
 * Per-object HTTP metadata stored beside the data (not in the database, so it travels
 * with the PVC backup and needs no schema migration).
 */
export type ObjectMeta = {
  contentType?: string;
  contentDisposition?: string;
  cacheControl?: string;
};

export type ObjectInfo = {
  /** Logical (plaintext) size in bytes. */
  size: number;
  mtime: Date;
  /** MD5 hex of the stored file (S3 single-PUT ETag), unquoted. */
  etag: string;
};

type BucketMeta = {
  publicRead: boolean;
  lifecycleRules?: BucketLifecycleRule[];
  /** When true, object bytes on disk are sealed; immutable after create. */
  encryptAtRest?: boolean;
};

/**
 * Filesystem layout: STORAGE_ROOT / bucket / key (key may contain subdirs).
 * Bucket policy: BUCKET_META_FILENAME in bucket root { "publicRead": boolean }.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private static readonly BUCKET_NAME_RE =
    /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$|^[a-z0-9]$/i;

  /** ETag cache keyed by path, size and mtime: a changed file can never hit a stale entry. */
  private readonly etagCache = new Map<string, string>();
  private static readonly ETAG_CACHE_MAX = 5000;

  constructor(
    private readonly config: ConfigService,
    private readonly malwareGate: MalwareGate,
  ) {}

  /**
   * MD5 hex of a file on disk with a bounded in-memory cache (S3 ETag of a single PUT).
   */
  private async cachedMd5(
    full: string,
    st: { size: number; mtimeMs: number },
  ): Promise<string> {
    const k = `${full}|${st.size}|${st.mtimeMs}`;
    const hit = this.etagCache.get(k);
    if (hit) return hit;
    const etag = await md5HexOfFile(full);
    if (this.etagCache.size >= StorageService.ETAG_CACHE_MAX) {
      const oldest = this.etagCache.keys().next().value;
      if (oldest !== undefined) this.etagCache.delete(oldest);
    }
    this.etagCache.set(k, etag);
    return etag;
  }

  private metaFilePath(bucket: string, key: string): string {
    this.resolveSafe(bucket, key);
    const digest = createHash('sha256').update(key).digest('hex');
    return path.join(
      this.bucketPath(bucket),
      OBJECT_META_DIR,
      'meta',
      `${digest}.json`,
    );
  }

  /** Sidecar written by the unreleased 0.1.5-patched image (plain content type only). */
  private legacyContentTypePath(bucket: string, key: string): string {
    const digest = createHash('sha256').update(key).digest('hex');
    return path.join(
      this.bucketPath(bucket),
      OBJECT_META_DIR,
      'content-type',
      digest,
    );
  }

  private pendingMetaPath(
    bucket: string,
    uploadId: string,
  ): string | undefined {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(uploadId)) return undefined;
    return path.join(
      this.bucketPath(bucket),
      OBJECT_META_DIR,
      'mpu',
      `${uploadId}.json`,
    );
  }

  private static cleanMeta(meta: ObjectMeta | undefined): ObjectMeta {
    const out: ObjectMeta = {};
    if (meta?.contentType) out.contentType = meta.contentType;
    if (meta?.contentDisposition)
      out.contentDisposition = meta.contentDisposition;
    if (meta?.cacheControl) out.cacheControl = meta.cacheControl;
    return out;
  }

  private async writeJsonAtomic(p: string, value: ObjectMeta): Promise<void> {
    await fs.mkdir(path.dirname(p), { recursive: true });
    const tmp = uniqueSiblingTempPath(p, 'meta');
    try {
      await fs.writeFile(tmp, JSON.stringify(value), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.rename(tmp, p);
    } catch (e) {
      await fs.unlink(tmp).catch(() => {});
      throw e;
    }
  }

  /**
   * Stores (or, when empty, clears) the HTTP metadata of an object.
   * An overwrite always replaces the old metadata: S3 semantics for a new object version.
   */
  async writeObjectMeta(
    bucket: string,
    key: string,
    meta?: ObjectMeta,
  ): Promise<void> {
    const p = this.metaFilePath(bucket, key);
    const clean = StorageService.cleanMeta(meta);
    await fs.unlink(this.legacyContentTypePath(bucket, key)).catch(() => {});
    if (Object.keys(clean).length === 0) {
      await fs.unlink(p).catch(() => {});
      return;
    }
    await this.writeJsonAtomic(p, clean);
  }

  /** Reads stored HTTP metadata; unreadable or missing sidecars mean "nothing stored". */
  async readObjectMeta(bucket: string, key: string): Promise<ObjectMeta> {
    try {
      const raw = await fs.readFile(this.metaFilePath(bucket, key), 'utf8');
      const j = JSON.parse(raw) as Record<string, unknown>;
      const out: ObjectMeta = {};
      if (typeof j.contentType === 'string') out.contentType = j.contentType;
      if (typeof j.contentDisposition === 'string')
        out.contentDisposition = j.contentDisposition;
      if (typeof j.cacheControl === 'string') out.cacheControl = j.cacheControl;
      return out;
    } catch {
      /* fall through to the legacy sidecar */
    }
    try {
      const legacy = (
        await fs.readFile(this.legacyContentTypePath(bucket, key), 'utf8')
      ).trim();
      return legacy ? { contentType: legacy } : {};
    } catch {
      return {};
    }
  }

  async deleteObjectMeta(bucket: string, key: string): Promise<void> {
    await fs.unlink(this.metaFilePath(bucket, key)).catch(() => {});
    await fs.unlink(this.legacyContentTypePath(bucket, key)).catch(() => {});
  }

  /** Remembers the metadata given at CreateMultipartUpload until the upload completes. */
  async setPendingUploadMeta(
    bucket: string,
    uploadId: string,
    meta?: ObjectMeta,
  ): Promise<void> {
    const p = this.pendingMetaPath(bucket, uploadId);
    const clean = StorageService.cleanMeta(meta);
    if (!p || Object.keys(clean).length === 0) return;
    await this.writeJsonAtomic(p, clean);
  }

  /** Returns and removes the metadata remembered for a multipart upload. */
  async takePendingUploadMeta(
    bucket: string,
    uploadId: string,
  ): Promise<ObjectMeta> {
    const p = this.pendingMetaPath(bucket, uploadId);
    if (!p) return {};
    try {
      const j = JSON.parse(await fs.readFile(p, 'utf8')) as ObjectMeta;
      return StorageService.cleanMeta(j);
    } catch {
      return {};
    } finally {
      await fs.unlink(p).catch(() => {});
    }
  }

  async discardPendingUploadMeta(
    bucket: string,
    uploadId: string,
  ): Promise<void> {
    const p = this.pendingMetaPath(bucket, uploadId);
    if (p) await fs.unlink(p).catch(() => {});
  }

  /**
   * Size, modification time and ETag for GET/HEAD/PUT responses.
   * @throws when the key is missing, not a file, or a sealed blob is invalid.
   */
  async getObjectInfo(bucket: string, key: string): Promise<ObjectInfo> {
    const full = this.resolveSafe(bucket, key);
    const st = await fs.stat(full);
    if (!st.isFile()) throw new Error('Not a file');
    const head = await this.headObject(bucket, key);
    const etag = await this.cachedMd5(full, st);
    return { size: head.size, mtime: head.mtime, etag };
  }

  /**
   * First bytes of a plaintext object for content sniffing. Sealed objects return undefined
   * (they are only sniffed when the extension tells nothing and the type was stored).
   */
  async peekObjectPrefix(
    bucket: string,
    key: string,
    bytes: number,
  ): Promise<Buffer | undefined> {
    if ((await this.readBucketMeta(bucket)).encryptAtRest === true)
      return undefined;
    const full = this.resolveSafe(bucket, key);
    const fh = await fs.open(full, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const { bytesRead } = await fh.read(buf, 0, bytes, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }

  private async readBucketMeta(bucket: string): Promise<BucketMeta> {
    const p = path.join(this.bucketPath(bucket), BUCKET_META_FILENAME);
    try {
      const raw = await fs.readFile(p, 'utf8');
      const j = JSON.parse(raw) as Partial<BucketMeta>;
      return {
        publicRead: j.publicRead === true,
        lifecycleRules: Array.isArray(j.lifecycleRules) ? j.lifecycleRules : [],
        encryptAtRest: j.encryptAtRest === true,
      };
    } catch {
      return { publicRead: false, lifecycleRules: [] };
    }
  }

  private async writeBucketMeta(
    bucket: string,
    meta: BucketMeta,
  ): Promise<void> {
    const dir = this.bucketPath(bucket);
    await fs.mkdir(dir, { recursive: true });
    const p = path.join(dir, BUCKET_META_FILENAME);
    await fs.writeFile(
      p,
      JSON.stringify(
        {
          publicRead: meta.publicRead === true,
          lifecycleRules: meta.lifecycleRules ?? [],
          ...(meta.encryptAtRest === true ? { encryptAtRest: true } : {}),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  }

  getRoot(): string {
    return path.resolve(
      this.config.get<string>('STORAGE_ROOT', './data/storage'),
    );
  }

  resolveSafe(bucket: string, key: string = ''): string {
    const root = this.getRoot();
    if (!StorageService.BUCKET_NAME_RE.test(bucket)) {
      throw new Error('Invalid bucket name');
    }
    const safeKey = key
      .replace(/^\/+/, '')
      .split('/')
      .filter(Boolean)
      .join(path.sep);
    const keyS3 = safeKey.split(path.sep).join('/');
    if (keyS3 === BUCKET_META_FILENAME || keyS3.startsWith('.lv-s3/')) {
      throw new Error('Reserved key');
    }
    const full = path.normalize(path.join(root, bucket, safeKey));
    const rootNorm = path.normalize(root + path.sep);
    if (
      !full.startsWith(rootNorm) &&
      full !== path.normalize(path.join(root, bucket))
    ) {
      throw new Error('Path escapes storage root');
    }
    return full;
  }

  bucketPath(bucket: string): string {
    return this.resolveSafe(bucket, '');
  }

  async listBuckets(): Promise<{ name: string; creationDate: Date }[]> {
    const root = this.getRoot();
    await fs.mkdir(root, { recursive: true });
    const entries = await fs.readdir(root, { withFileTypes: true });
    const out: { name: string; creationDate: Date }[] = [];
    for (const e of entries) {
      if (e.isDirectory() && StorageService.BUCKET_NAME_RE.test(e.name)) {
        const stat = await fs.stat(path.join(root, e.name));
        out.push({ name: e.name, creationDate: stat.birthtime });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Creates bucket directory and metadata. encryptAtRest is only allowed for new private buckets.
   */
  async createBucket(
    name: string,
    opts?: { encryptAtRest?: boolean },
  ): Promise<void> {
    await fs.mkdir(this.bucketPath(name), { recursive: true });
    await this.writeBucketMeta(name, {
      publicRead: false,
      lifecycleRules: [],
      ...(opts?.encryptAtRest === true ? { encryptAtRest: true } : {}),
    });
  }

  /**
   * Reads public-read and encrypt-at-rest flags from bucket metadata (single disk read).
   */
  async getBucketVisibility(bucket: string): Promise<{
    publicRead: boolean;
    encryptAtRest: boolean;
  }> {
    const meta = await this.readBucketMeta(bucket);
    return {
      publicRead: meta.publicRead === true,
      encryptAtRest: meta.encryptAtRest === true,
    };
  }

  /**
   * @returns true if object bytes are stored sealed on disk for this bucket.
   */
  async isBucketEncryptAtRest(bucket: string): Promise<boolean> {
    return (await this.getBucketVisibility(bucket)).encryptAtRest;
  }

  /**
   * @returns true if anonymous GET/HEAD/ListObjects allowed for this bucket.
   */
  async isBucketPublicRead(bucket: string): Promise<boolean> {
    return (await this.getBucketVisibility(bucket)).publicRead;
  }

  /**
   * Persists public/private read policy (writes still require SigV4).
   */
  async setBucketPublicRead(
    bucket: string,
    publicRead: boolean,
  ): Promise<void> {
    const meta = await this.readBucketMeta(bucket);
    meta.publicRead = publicRead;
    await this.writeBucketMeta(bucket, meta);
  }

  /**
   * Returns lifecycle configuration for one bucket.
   */
  async getBucketLifecycleRules(
    bucket: string,
  ): Promise<BucketLifecycleRule[]> {
    const meta = await this.readBucketMeta(bucket);
    return meta.lifecycleRules ?? [];
  }

  /**
   * Replaces lifecycle rules for one bucket.
   */
  async setBucketLifecycleRules(
    bucket: string,
    rules: BucketLifecycleRule[],
  ): Promise<void> {
    const meta = await this.readBucketMeta(bucket);
    meta.lifecycleRules = rules;
    await this.writeBucketMeta(bucket, meta);
  }

  /** @returns whether bucket directory exists */
  async bucketExistsOnDisk(bucket: string): Promise<boolean> {
    try {
      const st = await fs.stat(this.bucketPath(bucket));
      return st.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Returns true when bucket has no objects (files).
   * Matches Object Browser: empty folders do not block deletion.
   */
  async isBucketEmpty(name: string): Promise<boolean> {
    const { objects } = await this.listObjects(name, { maxKeys: 1 });
    return objects.length === 0;
  }

  /**
   * Deletes bucket directory including internal metadata files.
   */
  async deleteBucket(name: string): Promise<void> {
    await fs.rm(this.bucketPath(name), { recursive: true, force: true });
  }

  /**
   * Recursive file list under bucket with S3-style prefix and delimiter.
   */
  /**
   * Logical object size + mtime for listings (plaintext length when sealed on disk).
   */
  private async storedObjectListEntry(
    fullPath: string,
    encryptAtRest: boolean,
  ): Promise<{ size: number; mtime: Date; etag: string }> {
    const etag = await md5HexOfFile(fullPath);
    const st = await fs.stat(fullPath);
    if (!encryptAtRest) return { size: st.size, mtime: st.mtime, etag };
    if (st.size < 13) return { size: st.size, mtime: st.mtime, etag };
    const fh = await fs.open(fullPath, 'r');
    const prefix = Buffer.alloc(13);
    try {
      await fh.read(prefix, 0, 13, 0);
    } finally {
      await fh.close();
    }
    if (isSealedBlobPrefix(prefix)) {
      return {
        size: logicalSizeFromSealedPrefix(prefix),
        mtime: st.mtime,
        etag,
      };
    }
    return { size: st.size, mtime: st.mtime, etag };
  }

  async listObjects(
    bucket: string,
    opts: {
      prefix?: string;
      delimiter?: string;
      maxKeys?: number;
      startAfter?: string;
    },
  ): Promise<{
    objects: { key: string; size: number; lastModified: Date; etag: string }[];
    commonPrefixes: string[];
    isTruncated: boolean;
    nextContinuationToken?: string;
  }> {
    const encryptAtRest =
      (await this.readBucketMeta(bucket)).encryptAtRest === true;
    const base = this.bucketPath(bucket);
    return walkBucketObjects(
      base,
      { ...opts, bucketMetaFilename: BUCKET_META_FILENAME },
      (fullPath) => this.storedObjectListEntry(fullPath, encryptAtRest),
    );
  }

  /**
   * Writes a buffered object to a plaintext temp, then scans and publishes.
   * @param bucket - Destination bucket name.
   * @param key - Destination object key.
   * @param body - Complete plaintext object bytes.
   * @returns Promise resolved after malware gate and atomic publication.
   */
  async putObject(
    bucket: string,
    key: string,
    body: Buffer,
    meta?: ObjectMeta,
  ): Promise<void> {
    const full = this.resolveSafe(bucket, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const temporaryPath = uniqueSiblingTempPath(full, 'buffer');
    try {
      await fs.writeFile(temporaryPath, body);
      await this.publishPlaintextTemp(bucket, key, temporaryPath);
      await this.writeObjectMeta(bucket, key, meta);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => {});
      throw error;
    }
  }

  /**
   * Streams an object to disk while enforcing a plaintext byte limit.
   * @param bucket - Destination bucket name.
   * @param key - Destination object key.
   * @param source - Readable plaintext object stream.
   * @param maxBytes - Maximum accepted plaintext size in bytes.
   * @returns The number of plaintext bytes stored.
   */
  async putObjectFromStream(
    bucket: string,
    key: string,
    source: NodeJS.ReadableStream,
    maxBytes: number,
    meta?: ObjectMeta,
  ): Promise<{ size: number; etag: string }> {
    const full = this.resolveSafe(bucket, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const plainTempPath = uniqueSiblingTempPath(full, 'plain');
    try {
      const { bytesWritten } = await streamToFile(
        source,
        plainTempPath,
        maxBytes,
        STREAM_UPLOAD_VALIDATION,
      );
      await this.publishPlaintextTemp(bucket, key, plainTempPath);
      await this.writeObjectMeta(bucket, key, meta);
      const stored = await fs.stat(full);
      return { size: bytesWritten, etag: await this.cachedMd5(full, stored) };
    } catch (error) {
      await fs.unlink(plainTempPath).catch(() => {});
      throw error;
    }
  }

  /**
   * Scans plaintext temp then seals or renames into the final object path.
   * Used by putObject, putObjectFromStream, and CompleteMultipart.
   * @param bucket - Destination bucket name.
   * @param key - Destination object key.
   * @param plainTempPath - Absolute path to assembled plaintext temp file.
   * @returns Promise resolved after malware gate and atomic publish.
   */
  async publishPlaintextTemp(
    bucket: string,
    key: string,
    plainTempPath: string,
  ): Promise<void> {
    await this.malwareGate.assertClean(plainTempPath, { bucket, key });
    const seal = (await this.readBucketMeta(bucket)).encryptAtRest === true;
    if (seal) {
      await this.sealPlaintextTempAsObject(bucket, key, plainTempPath);
      return;
    }
    const full = this.resolveSafe(bucket, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.rename(plainTempPath, full);
  }

  /**
   * Seals and atomically publishes a plaintext temporary file.
   * @param bucket - Destination bucket name.
   * @param key - Destination object key.
   * @param plainTempPath - Unique plaintext temporary file to seal.
   * @returns Promise resolved after publication and temporary-file cleanup.
   */
  async sealPlaintextTempAsObject(
    bucket: string,
    key: string,
    plainTempPath: string,
  ): Promise<void> {
    const full = this.resolveSafe(bucket, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const master = this.config.getOrThrow<string>('MASTER_ENCRYPTION_KEY');
    const { encKey, macKey } = deriveAtRestKeys(master, bucket);
    const sealedTempPath = uniqueSiblingTempPath(full, 'sealed');
    try {
      await sealPlaintextFileToSealedFile(
        plainTempPath,
        sealedTempPath,
        encKey,
        macKey,
      );
      await fs.rename(sealedTempPath, full);
    } finally {
      await Promise.all([
        fs.unlink(sealedTempPath).catch(() => {}),
        fs.unlink(plainTempPath).catch(() => {}),
      ]);
    }
  }

  async getObjectStream(
    bucket: string,
    key: string,
    range?: ByteRange,
  ): Promise<{ stream: Readable; size: number; mtime: Date }> {
    const full = this.resolveSafe(bucket, key);
    const st = await fs.stat(full);
    if (!st.isFile()) throw new Error('Not a file');
    const encryptAtRest =
      (await this.readBucketMeta(bucket)).encryptAtRest === true;
    if (encryptAtRest) {
      const magicPeek = Buffer.alloc(4);
      const fh = await fs.open(full, 'r');
      try {
        await fh.read(magicPeek, 0, 4, 0);
      } finally {
        await fh.close();
      }
      if (!magicPeek.equals(AT_REST_MAGIC)) {
        throw new Error('Encrypted bucket object is not sealed');
      }
      const master = this.config.getOrThrow<string>('MASTER_ENCRYPTION_KEY');
      const { encKey, macKey } = deriveAtRestKeys(master, bucket);
      const opened = await openVerifiedPlaintextReadStream(
        full,
        encKey,
        macKey,
      );
      if (!range) return opened;
      return {
        ...opened,
        stream: sliceStream(opened.stream, range.start, range.end),
      };
    }
    return {
      stream: range
        ? fsSync.createReadStream(full, { start: range.start, end: range.end })
        : fsSync.createReadStream(full),
      size: st.size,
      mtime: st.mtime,
    };
  }

  async headObject(
    bucket: string,
    key: string,
  ): Promise<{ size: number; mtime: Date }> {
    const full = this.resolveSafe(bucket, key);
    const st = await fs.stat(full);
    if (!st.isFile()) throw new Error('Not a file');
    const encryptAtRest =
      (await this.readBucketMeta(bucket)).encryptAtRest === true;
    if (encryptAtRest) {
      if (st.size < 13) throw new Error('Invalid sealed object');
      const fh = await fs.open(full, 'r');
      const prefix = Buffer.alloc(13);
      try {
        await fh.read(prefix, 0, 13, 0);
      } finally {
        await fh.close();
      }
      if (!isSealedBlobPrefix(prefix)) throw new Error('Invalid sealed object');
      return { size: logicalSizeFromSealedPrefix(prefix), mtime: st.mtime };
    }
    return { size: st.size, mtime: st.mtime };
  }

  /**
   * Returns true if directory has no user-visible content (ignores .DS_Store, Thumbs.db, etc.).
   */
  private isDirEmptyForCleanup(dir: string, entries: string[]): boolean {
    const ignore = new Set([BUCKET_META_FILENAME, '.DS_Store', 'Thumbs.db']);
    return entries.every((e) => e.startsWith('.lv-s3') || ignore.has(e));
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    const full = this.resolveSafe(bucket, key);
    await fs.unlink(full).catch(() => {});
    await this.deleteObjectMeta(bucket, key).catch(() => {});
    const bucketRoot = path.normalize(this.bucketPath(bucket) + path.sep);
    let cur = path.dirname(full);
    while (true) {
      const curNorm = path.normalize(cur) + path.sep;
      if (curNorm === bucketRoot || !curNorm.startsWith(bucketRoot)) break;
      try {
        const entries = await fs.readdir(cur);
        if (!this.isDirEmptyForCleanup(cur, entries)) break;
        await fs.rmdir(cur);
        cur = path.dirname(cur);
      } catch {
        break;
      }
    }
  }

  /**
   * Removes an empty folder (only optional .DS_Store / Thumbs.db / .lv-s3* inside).
   */
  async deleteFolder(bucket: string, folderPath: string): Promise<void> {
    const normalized = folderPath.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normalized) throw new Error('path required');
    this.resolveSafe(bucket, normalized + '/x');
    const full = path.join(this.bucketPath(bucket), ...normalized.split('/'));
    const rootNorm = path.normalize(this.bucketPath(bucket) + path.sep);
    if (
      !full.startsWith(rootNorm) ||
      full === path.normalize(this.bucketPath(bucket))
    ) {
      throw new Error('Path escapes storage root');
    }
    let st: import('fs').Stats;
    try {
      st = await fs.stat(full);
    } catch {
      throw new Error('Folder not found');
    }
    if (!st.isDirectory()) throw new Error('Not a folder');
    const entries = await fs.readdir(full, { withFileTypes: true });
    const ignore = new Set(['.DS_Store', 'Thumbs.db', BUCKET_META_FILENAME]);
    for (const e of entries) {
      if (e.name.startsWith('.lv-s3') || ignore.has(e.name)) {
        await fs.unlink(path.join(full, e.name)).catch(() => {});
        continue;
      }
      if (e.isDirectory()) throw new Error('Folder not empty');
      throw new Error('Folder not empty');
    }
    await fs.rmdir(full);
  }

  /**
   * Creates a directory prefix under the bucket (filesystem folders).
   */
  async mkdirPrefix(bucket: string, prefix: string): Promise<void> {
    const normalized = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normalized) return;
    this.resolveSafe(bucket, normalized + '/x');
    const full = path.join(this.bucketPath(bucket), ...normalized.split('/'));
    const rootNorm = path.normalize(this.bucketPath(bucket) + path.sep);
    if (
      !full.startsWith(rootNorm) &&
      full !== path.normalize(this.bucketPath(bucket))
    ) {
      throw new Error('Path escapes storage root');
    }
    await fs.mkdir(full, { recursive: true });
  }
}

/**
 * Yields bytes start..end (inclusive) of a plaintext stream; stops reading once the range is served.
 * Used for ranges on sealed objects, whose MAC is verified before the first byte is produced.
 */
function sliceStream(source: Readable, start: number, end: number): Readable {
  async function* gen(): AsyncGenerator<Buffer> {
    let pos = 0;
    try {
      for await (const chunk of source) {
        const b = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as Uint8Array);
        const chunkStart = pos;
        pos += b.length;
        if (pos <= start) continue;
        const from = Math.max(start, chunkStart) - chunkStart;
        const to = Math.min(end + 1, pos) - chunkStart;
        if (to > from) yield b.subarray(from, to);
        if (pos > end) break;
      }
    } finally {
      source.destroy();
    }
  }
  return Readable.from(gen());
}
