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
import { KeyedMutex } from '../../common/keyed-mutex';
import { isLvS3TempName } from '../../common/temp-names';
import { streamToFile } from '../../common/stream-to-file';
import type { UploadPipeline } from '../../common/upload-pipeline';
import {
  openSealedRange,
  sealPlaintextFileV2,
  sealedVersionOf,
} from '../../common/sealed-v2';
import { listFromKeys, type ListOptions, type ListResult } from './list-engine';
import {
  normalizeContentEncoding,
  normalizeContentLanguage,
  normalizeExpires,
  userMetadataHeaders,
} from '../../common/object-metadata';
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
  /** Stored as sent, without the `aws-chunked` upload framing. */
  contentEncoding?: string;
  contentLanguage?: string;
  /** HTTP date. */
  expires?: string;
  /** `x-amz-meta-*` values by lower-case name (no prefix). */
  userMeta?: Record<string, string>;
  /**
   * ETag to report instead of the MD5 of the file (multipart objects: `md5-N`). Only trusted while the
   * file still has the recorded size and mtime (see `etagFor`), so a replaced file can never inherit it.
   */
  etag?: string;
  /** Size and mtime (ms) of the file the stored `etag` belongs to. */
  etagFor?: { size: number; mtimeMs: number };
  /** Verified `x-amz-checksum-*` of the whole object (base64 value as sent). */
  checksum?: {
    algorithm: 'crc32' | 'crc32c' | 'sha1' | 'sha256';
    value: string;
  };
};

/** Conditions of a write (S3 conditional writes). */
export type WritePreconditions = {
  /** `If-None-Match: *` - create only when the key does not exist. */
  ifNoneMatchAny?: boolean;
  /** `If-Match: "<etag>"` - replace only when the current ETag equals this (quotes optional). */
  ifMatch?: string;
};

/** Failure of a write precondition; mapped to 412 / 404 by the controller. */
export class PreconditionError extends Error {
  constructor(
    readonly kind: 'failed' | 'no-such-key',
    message: string,
  ) {
    super(message);
  }
}

export type ObjectInfo = {
  /** Logical (plaintext) size in bytes. */
  size: number;
  mtime: Date;
  /** ETag, unquoted: MD5 hex of the stored file, or `md5-N` for a completed multipart upload. */
  etag: string;
  /** Verified whole-object checksum, when the client supplied one. */
  checksum?: ObjectMeta['checksum'];
};

type BucketMeta = {
  publicRead: boolean;
  lifecycleRules?: BucketLifecycleRule[];
  /** When true, object bytes on disk are sealed; immutable after create. */
  encryptAtRest?: boolean;
  /**
   * When true, HTML/SVG/XML objects of this bucket may be shown inline (website hosting). Default false:
   * active content is always a download with a sandbox CSP. Written only when true, so the file of every
   * other bucket is byte-identical to 0.2.0 and a 0.2.0 reader simply ignores the key.
   */
  allowActiveContentInline?: boolean;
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

  /** Makes "check precondition, then rename" atomic against other writers of the same key (single process). */
  private readonly keyLock = new KeyedMutex();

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
    const enc = normalizeContentEncoding(meta?.contentEncoding);
    if (enc) out.contentEncoding = enc;
    const lang = normalizeContentLanguage(meta?.contentLanguage);
    if (lang) out.contentLanguage = lang;
    const exp = normalizeExpires(meta?.expires);
    if (exp) out.expires = exp;
    if (meta?.userMeta) {
      // only values that survive response-header rendering are kept
      const rendered = userMetadataHeaders(meta.userMeta);
      const kept: Record<string, string> = {};
      for (const [h, v] of Object.entries(rendered))
        kept[h.slice('x-amz-meta-'.length)] = v;
      if (Object.keys(kept).length) out.userMeta = kept;
    }
    if (
      meta?.etag &&
      /^[0-9a-f]{32}(-\d{1,5})?$/.test(meta.etag) &&
      meta.etagFor &&
      Number.isSafeInteger(meta.etagFor.size) &&
      Number.isFinite(meta.etagFor.mtimeMs)
    ) {
      out.etag = meta.etag;
      out.etagFor = { size: meta.etagFor.size, mtimeMs: meta.etagFor.mtimeMs };
    }
    const c = meta?.checksum;
    if (
      c &&
      ['crc32', 'crc32c', 'sha1', 'sha256'].includes(c.algorithm) &&
      typeof c.value === 'string' &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(c.value) &&
      c.value.length <= 64
    ) {
      out.checksum = { algorithm: c.algorithm, value: c.value };
    }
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
      const extra = StorageService.cleanMeta(j as ObjectMeta);
      if (extra.etag) {
        out.etag = extra.etag;
        out.etagFor = extra.etagFor;
      }
      if (extra.checksum) out.checksum = extra.checksum;
      if (extra.contentEncoding) out.contentEncoding = extra.contentEncoding;
      if (extra.contentLanguage) out.contentLanguage = extra.contentLanguage;
      if (extra.expires) out.expires = extra.expires;
      if (extra.userMeta) out.userMeta = extra.userMeta;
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

  /** Reads the metadata remembered for a multipart upload WITHOUT removing it (a failed complete keeps the upload open). */
  async peekPendingUploadMeta(
    bucket: string,
    uploadId: string,
  ): Promise<ObjectMeta> {
    const p = this.pendingMetaPath(bucket, uploadId);
    if (!p) return {};
    try {
      return StorageService.cleanMeta(
        JSON.parse(await fs.readFile(p, 'utf8')) as ObjectMeta,
      );
    } catch {
      return {};
    }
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
    const meta = await this.readObjectMeta(bucket, key);
    const etag = (await this.etagFor(full, st, meta)) as string;
    return {
      size: head.size,
      mtime: head.mtime,
      etag,
      checksum: meta.checksum,
    };
  }

  /**
   * ETag of a stored file: the multipart `md5-N` recorded at completion while the file is still the one
   * it was recorded for (same size and mtime), else the MD5 of the file.
   */
  private async etagFor(
    full: string,
    st: { size: number; mtimeMs: number },
    meta: ObjectMeta,
  ): Promise<string> {
    if (
      meta.etag &&
      meta.etagFor &&
      meta.etagFor.size === st.size &&
      Math.abs(meta.etagFor.mtimeMs - st.mtimeMs) < 1
    ) {
      return meta.etag;
    }
    return this.cachedMd5(full, st);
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
        allowActiveContentInline: j.allowActiveContentInline === true,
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
          ...(meta.allowActiveContentInline === true
            ? { allowActiveContentInline: true }
            : {}),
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

  /**
   * Maps (bucket, key) to a path below `<root>/<bucket>`. This is the only guard between a client-controlled
   * key and the filesystem, so it is explicit instead of "normalise and hope":
   * - the bucket must be a valid bucket name (never a path);
   * - every key segment must be non-empty and must not be `.` or `..` (no collapsing, no escaping);
   * - NUL and backslash are refused;
   * - the reserved folder and the bucket meta file are not addressable as objects.
   * The result is verified to stay inside the bucket directory (not just inside the storage root).
   */
  resolveSafe(bucket: string, key: string = ''): string {
    const root = this.getRoot();
    if (!StorageService.BUCKET_NAME_RE.test(bucket)) {
      throw new Error('Invalid bucket name');
    }
    const bucketDir = path.join(root, bucket);
    // A leading slash is tolerated (callers pass keys with or without it); the rest must be exact.
    const rel = key.replace(/^\/+/, '');
    if (rel === '') return bucketDir;
    if (rel.includes('\u0000') || rel.includes('\\')) {
      throw new Error('Invalid character in key');
    }
    const segments = rel.split('/');
    // A trailing slash (folder marker) is the only place an empty segment is allowed.
    const last = segments.length - 1;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg === '' && i === last && last > 0) continue;
      if (seg === '' || seg === '.' || seg === '..') {
        throw new Error('Invalid key segment');
      }
    }
    if (
      rel === BUCKET_META_FILENAME ||
      rel.startsWith('.lv-s3/') ||
      rel === '.lv-s3'
    ) {
      throw new Error('Reserved key');
    }
    // The server's own temporary files (in-flight or crashed uploads, copies, seals) are not objects: they can
    // neither be read nor written by key, so half-written data is never served and a client key cannot collide
    // with what the maintenance job sweeps.
    if (isLvS3TempName(segments[segments.length - 1] ?? '')) {
      throw new Error('Reserved key');
    }
    const full = path.join(bucketDir, ...segments.filter((s) => s !== ''));
    if (full !== bucketDir && !full.startsWith(bucketDir + path.sep)) {
      throw new Error('Path escapes bucket');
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
    allowActiveContentInline: boolean;
  }> {
    const meta = await this.readBucketMeta(bucket);
    return {
      publicRead: meta.publicRead === true,
      encryptAtRest: meta.encryptAtRest === true,
      allowActiveContentInline: meta.allowActiveContentInline === true,
    };
  }

  /** Per-bucket switch for showing HTML/SVG/XML inline instead of as a download. */
  async setAllowActiveContentInline(
    bucket: string,
    allow: boolean,
  ): Promise<void> {
    const meta = await this.readBucketMeta(bucket);
    await this.writeBucketMeta(bucket, {
      ...meta,
      allowActiveContentInline: allow,
    });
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
    key?: string,
    bucket?: string,
  ): Promise<{ size: number; mtime: Date; etag: string }> {
    const st = await fs.stat(fullPath);
    let etag: string;
    if (bucket !== undefined && key !== undefined) {
      const meta = await this.readObjectMeta(bucket, key);
      etag = await this.etagFor(fullPath, st, meta);
    } else {
      etag = await md5HexOfFile(fullPath);
    }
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

  /**
   * S3 port listing (v1 and v2): exact S3 semantics, see list-engine.ts. The directory walk only collects KEYS
   * (cheap); size, mtime and ETag are read only for the entries that end up on the returned page, so a page of
   * 1000 out of a million keys costs 1000 stat/etag reads, not a million.
   */
  async listForS3(bucket: string, opts: ListOptions): Promise<ListResult> {
    const base = this.bucketPath(bucket);
    const encryptAtRest =
      (await this.readBucketMeta(bucket)).encryptAtRest === true;
    const prefix = opts.prefix ?? '';
    const keys: { key: string; full: string }[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries: import('fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name === BUCKET_META_FILENAME || e.name.startsWith('.lv-s3'))
          continue;
        // our own in-flight / crashed temporary files are not objects (a directory with such a name is user data)
        if (!e.isDirectory() && isLvS3TempName(e.name)) continue;
        const keyRel = rel ? `${rel}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          // prune directories that cannot contain the prefix
          const dirKey = `${keyRel}/`;
          if (
            prefix &&
            !dirKey.startsWith(prefix) &&
            !prefix.startsWith(dirKey)
          )
            continue;
          await walk(full, keyRel);
        } else if (keyRel.startsWith(prefix)) {
          keys.push({ key: keyRel, full });
        }
      }
    };
    await walk(base, '');
    const byKey = new Map(keys.map((k) => [k.key, k.full]));
    const skeleton = listFromKeys(
      keys.map((k) => ({
        key: k.key,
        size: 0,
        lastModified: new Date(0),
        etag: '',
      })),
      opts,
    );
    const objects = await Promise.all(
      skeleton.objects.map(async (o) => {
        const full = byKey.get(o.key)!;
        const { size, mtime, etag } = await this.storedObjectListEntry(
          full,
          encryptAtRest,
          o.key,
          bucket,
        );
        return { key: o.key, size, lastModified: mtime, etag };
      }),
    );
    return { ...skeleton, objects };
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
      (fullPath, key) =>
        this.storedObjectListEntry(fullPath, encryptAtRest, key, bucket),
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
    options?: {
      /** Decoding + digest pipeline; when given, `source` is already wired into it. */
      pipeline?: UploadPipeline;
      preconditions?: WritePreconditions;
    },
  ): Promise<{
    size: number;
    etag: string;
    checksum?: ObjectMeta['checksum'];
  }> {
    const full = this.resolveSafe(bucket, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const plainTempPath = uniqueSiblingTempPath(full, 'plain');
    try {
      const { bytesWritten } = await streamToFile(
        options?.pipeline ? options.pipeline.stream : source,
        plainTempPath,
        maxBytes,
        STREAM_UPLOAD_VALIDATION,
      );
      // Everything is on disk but nothing is published: refuse corrupted uploads here.
      const verified = options?.pipeline?.verify();
      const checksum = verified?.checksum ?? meta?.checksum;
      const finalMeta: ObjectMeta | undefined = checksum
        ? { ...meta, checksum }
        : meta;
      await this.publishWithPreconditions(
        bucket,
        key,
        plainTempPath,
        finalMeta,
        options?.preconditions,
      );
      const stored = await fs.stat(full);
      const info = await this.readObjectMeta(bucket, key);
      return {
        size: bytesWritten,
        etag: await this.etagFor(full, stored, info),
        checksum: info.checksum,
      };
    } catch (error) {
      await fs.unlink(plainTempPath).catch(() => {});
      throw error;
    }
  }

  /**
   * Evaluates write preconditions and publishes a plaintext temp file as the object, atomically with
   * respect to other writers of the same key (one in-process lock per bucket/key).
   * @throws PreconditionError when `If-None-Match: *` / `If-Match` do not hold; the temp file is NOT removed here.
   */
  async publishWithPreconditions(
    bucket: string,
    key: string,
    plainTempPath: string,
    meta: ObjectMeta | undefined,
    preconditions?: WritePreconditions,
    /** ETag to report instead of the file MD5 (multipart `md5-N`); bound to the published file's size/mtime. */
    etagOverride?: string,
  ): Promise<void> {
    const full = this.resolveSafe(bucket, key);
    await this.keyLock.run(`${bucket}/${key}`, async () => {
      if (
        preconditions?.ifNoneMatchAny ||
        preconditions?.ifMatch !== undefined
      ) {
        let st: import('fs').Stats | undefined;
        try {
          st = await fs.stat(full);
          if (!st.isFile()) st = undefined;
        } catch {
          st = undefined;
        }
        if (preconditions.ifNoneMatchAny && st) {
          throw new PreconditionError('failed', 'The object already exists');
        }
        if (preconditions.ifMatch !== undefined) {
          if (!st) throw new PreconditionError('no-such-key', 'No such key');
          const current = await this.etagFor(
            full,
            st,
            await this.readObjectMeta(bucket, key),
          );
          const wanted = preconditions.ifMatch
            .split(',')
            .map((v) => v.trim().replace(/^W\//, '').replace(/^"|"$/g, ''));
          if (!wanted.includes(current) && !wanted.includes('*')) {
            throw new PreconditionError('failed', 'ETag does not match');
          }
        }
      }
      await this.publishPlaintextTemp(bucket, key, plainTempPath);
      let finalMeta = meta;
      if (etagOverride) {
        const published = await fs.stat(full);
        finalMeta = {
          ...meta,
          etag: etagOverride,
          etagFor: { size: published.size, mtimeMs: published.mtimeMs },
        };
      }
      await this.writeObjectMeta(bucket, key, finalMeta);
    });
  }

  /**
   * Server-side copy. The bytes are copied to a plaintext temp beside the destination (decrypting a sealed
   * source) and then published like any upload, so the malware gate, sealing of an encrypt-at-rest destination,
   * atomic rename and write preconditions all apply to a copy exactly as they do to a PUT.
   *
   * @param range inclusive byte range of the source to copy (UploadPartCopy); omitted = whole object
   * @returns size of the copied bytes and the stored ETag
   */
  async copyObject(
    srcBucket: string,
    srcKey: string,
    dstBucket: string,
    dstKey: string,
    options: {
      meta?: ObjectMeta;
      preconditions?: WritePreconditions;
      maxBytes?: number;
    } = {},
  ): Promise<{ size: number; etag: string; mtime: Date }> {
    const srcFull = this.resolveSafe(srcBucket, srcKey);
    const st = await fs.stat(srcFull);
    if (!st.isFile()) throw new Error('Not a file');
    const dstFull = this.resolveSafe(dstBucket, dstKey);
    await fs.mkdir(path.dirname(dstFull), { recursive: true });
    const plainTempPath = uniqueSiblingTempPath(dstFull, 'copy');
    try {
      const { stream } = await this.getObjectStream(srcBucket, srcKey);
      const { bytesWritten } = await streamToFile(
        stream,
        plainTempPath,
        options.maxBytes ?? Number.MAX_SAFE_INTEGER,
      );
      await this.publishWithPreconditions(
        dstBucket,
        dstKey,
        plainTempPath,
        options.meta,
        options.preconditions,
      );
      const stored = await fs.stat(dstFull);
      const info = await this.readObjectMeta(dstBucket, dstKey);
      return {
        size: bytesWritten,
        etag: await this.etagFor(dstFull, stored, info),
        mtime: stored.mtime,
      };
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
      // v1 is the default so that the previous release (rollback line) can still read new objects;
      // v2 (per-chunk MACs, ranged reads touch only the covering chunks) is opt-in.
      if (process.env.AT_REST_FORMAT_VERSION === '2') {
        await sealPlaintextFileV2(
          plainTempPath,
          sealedTempPath,
          encKey,
          macKey,
        );
      } else {
        await sealPlaintextFileToSealedFile(
          plainTempPath,
          sealedTempPath,
          encKey,
          macKey,
        );
      }
      await fs.rename(sealedTempPath, full);
    } finally {
      await Promise.all([
        fs.unlink(sealedTempPath).catch(() => {}),
        fs.unlink(plainTempPath).catch(() => {}),
      ]);
    }
  }

  /**
   * Rewrites one v1 sealed object as v2 (seekable chunk MACs) without changing what clients see.
   *
   * Steps: (1) verify and decrypt the old file into a private plaintext temp file (a corrupted object throws here
   * and is left untouched); (2) seal that as v2 into a sibling temp file; (3) under the per-key lock re-stat the
   * original and publish only if size and mtime are still what step 1 saw, pinning the pre-reseal ETag to the new
   * file in the sidecar so `If-Match` and multipart `md5-N` ETags keep working; (4) clean up both temp files.
   * The expensive steps run OUTSIDE the lock; a concurrent PUT therefore wins and the reseal reports 'changed'.
   * A crash at any point leaves either the old object or the new one, never a mixture (rename is atomic); the only
   * window is between the rename and the sidecar write, where the ETag falls back to the MD5 of the file (cosmetic).
   * @returns 'resealed', 'alreadyV2' (nothing to do) or 'changed' (replaced while being resealed; nothing published)
   */
  async resealObject(
    bucket: string,
    key: string,
    hooks?: { afterSeal?: () => Promise<void> },
  ): Promise<'resealed' | 'alreadyV2' | 'changed'> {
    const full = this.resolveSafe(bucket, key);
    const before = await fs.stat(full);
    if (!before.isFile()) throw new Error('Not a file');
    const version = await sealedVersionOf(full);
    if (version === 2) return 'alreadyV2';
    if (version !== 1) throw new Error('Object is not a sealed v1 object');

    const master = this.config.getOrThrow<string>('MASTER_ENCRYPTION_KEY');
    const { encKey, macKey } = deriveAtRestKeys(master, bucket);
    const plainTemp = uniqueSiblingTempPath(full, 'reseal');
    const sealedTemp = uniqueSiblingTempPath(full, 'sealed');
    try {
      const opened = await openVerifiedPlaintextReadStream(
        full,
        encKey,
        macKey,
      );
      // bounded by the size the sealed header declares (and the MAC has just verified)
      await streamToFile(opened.stream, plainTemp, opened.size);
      await sealPlaintextFileV2(plainTemp, sealedTemp, encKey, macKey);
      if (hooks?.afterSeal) await hooks.afterSeal();

      return await this.keyLock.run(`${bucket}/${key}`, async () => {
        const now = await fs.stat(full).catch(() => undefined);
        if (
          !now ||
          now.size !== before.size ||
          Math.abs(now.mtimeMs - before.mtimeMs) >= 1
        ) {
          return 'changed' as const;
        }
        // The ETag clients know: the recorded one while it is still bound to this very file, else the MD5 of it.
        const meta = await this.readObjectMeta(bucket, key);
        const etag = await this.etagFor(full, before, meta);
        await fs.rename(sealedTemp, full);
        const after = await fs.stat(full);
        await this.writeObjectMeta(bucket, key, {
          ...meta,
          etag,
          etagFor: { size: after.size, mtimeMs: after.mtimeMs },
        });
        return 'resealed' as const;
      });
    } finally {
      await Promise.all([
        fs.unlink(plainTemp).catch(() => {}),
        fs.unlink(sealedTemp).catch(() => {}),
      ]);
    }
  }

  /**
   * Every object key of a bucket in key order, paged through the normal walker with a stat-only entry reader
   * (no MD5 of the file, which would read every object once more).
   */
  private async listAllKeys(bucket: string): Promise<string[]> {
    const base = this.bucketPath(bucket);
    const keys: string[] = [];
    let startAfter: string | undefined;
    for (;;) {
      const page = await walkBucketObjects(
        base,
        { maxKeys: 1000, startAfter, bucketMetaFilename: BUCKET_META_FILENAME },
        async (fullPath) => {
          const st = await fs.stat(fullPath);
          return { size: st.size, mtime: st.mtime, etag: '' };
        },
      );
      for (const o of page.objects) keys.push(o.key);
      if (!page.isTruncated || page.objects.length === 0) break;
      startAfter = page.objects[page.objects.length - 1].key;
    }
    return keys;
  }

  /**
   * Reseals every v1 object of an encrypt-at-rest bucket, one at a time. Restartable: objects that are already v2
   * are counted and skipped, a failure of one object (for example corruption) is counted and does not stop the rest.
   */
  async resealBucket(bucket: string): Promise<{
    resealed: number;
    alreadyV2: number;
    changed: number;
    failed: number;
    failures: string[];
  }> {
    const out = {
      resealed: 0,
      alreadyV2: 0,
      changed: 0,
      failed: 0,
      failures: [] as string[],
    };
    const keys = await this.listAllKeys(bucket);
    for (const key of keys) {
      try {
        const r = await this.resealObject(bucket, key);
        if (r === 'resealed') out.resealed++;
        else if (r === 'alreadyV2') out.alreadyV2++;
        else out.changed++;
      } catch (e) {
        out.failed++;
        // keys are not secrets, error text can name paths: report the key only
        if (out.failures.length < 50) out.failures.push(key);
        this.logger.warn(
          `reseal failed for ${bucket}/${key}: ${(e as Error).name}`,
        );
      }
    }
    return out;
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
      // Dispatches on the file's version byte: v1 = whole-file MAC then slice, v2 = only the covering chunks.
      return openSealedRange(full, encKey, macKey, range);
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
      if (
        e.name.startsWith('.lv-s3') ||
        ignore.has(e.name) ||
        // a crashed upload's temp file is not an object: it must not keep a folder alive
        (!e.isDirectory() && isLvS3TempName(e.name))
      ) {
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
