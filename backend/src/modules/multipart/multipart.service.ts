import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MultipartUploadEntity } from '../../entities/multipart-upload.entity';
import { MultipartPartEntity } from '../../entities/multipart-part.entity';
import {
  StorageService,
  type ObjectMeta,
  type WritePreconditions,
} from '../storage/storage.service';
import type { UploadPipeline } from '../../common/upload-pipeline';
import type { ChecksumAlgorithm } from '../../common/checksums';
import { uniqueSiblingTempPath } from '../../common/atomic-file';
import {
  pageOpenUploads,
  type UploadsPage,
} from '../../common/multipart-listing';
import { md5HexOfFile } from '../../common/file-md5';
import { STREAM_UPLOAD_VALIDATION } from '../../common/upload-validation';
import { streamToFile } from '../../common/stream-to-file';
import {
  s3MultipartMaxPartBytes,
  s3MultipartMinPartBytes,
} from '../../config/s3-upload-limits';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { Readable } from 'stream';

/** Part list of CompleteMultipartUpload does not match the stored parts (S3: InvalidPart). */
export class InvalidPartError extends Error {}

type StoredPartChecksum = { algorithm: ChecksumAlgorithm; value: string };

@Injectable()
export class MultipartService {
  constructor(
    @InjectRepository(MultipartUploadEntity)
    private readonly uploads: Repository<MultipartUploadEntity>,
    @InjectRepository(MultipartPartEntity)
    private readonly parts: Repository<MultipartPartEntity>,
    private readonly storage: StorageService,
  ) {}

  /**
   * Starts a multipart upload session.
   */
  async initiate(
    bucket: string,
    key: string,
    partSize?: number,
    totalSize?: number,
    meta?: ObjectMeta,
  ): Promise<MultipartUploadEntity> {
    const exists = await this.storage.bucketExistsOnDisk(bucket);
    if (!exists) throw new NotFoundException('Bucket not found');
    const k = key.replace(/^\/+/, '');
    if (!k) throw new BadRequestException('key required');
    const upload = this.uploads.create({
      uploadId: crypto.randomUUID().replace(/-/g, ''),
      bucket,
      objectKey: k,
      status: 'in_progress',
      partSize: partSize ?? null,
      totalSize: totalSize ?? null,
    });
    const saved = await this.uploads.save(upload);
    await this.storage.setPendingUploadMeta(bucket, saved.uploadId, meta);
    return saved;
  }

  /**
   * Stores one uploaded part for an upload session.
   */
  async uploadPart(
    bucket: string,
    uploadId: string,
    partNumber: number,
    body: Buffer,
  ): Promise<{ etag: string; size: number }> {
    return this.uploadPartFromStream(
      bucket,
      uploadId,
      partNumber,
      Readable.from(body),
      body.length,
    );
  }

  /**
   * Streams one bounded part to disk and stores its multipart metadata.
   * @param bucket - Bucket containing the multipart upload.
   * @param uploadId - Active multipart upload identifier.
   * @param partNumber - One-based part number from 1 through 10000.
   * @param source - Readable part payload.
   * @param declaredContentLength - Optional Content-Length for early validation.
   * @returns Stored part ETag and byte size.
   */
  async uploadPartFromStream(
    bucket: string,
    uploadId: string,
    partNumber: number,
    source: NodeJS.ReadableStream,
    declaredContentLength?: number,
    options?: { pipeline?: UploadPipeline },
  ): Promise<{ etag: string; size: number; checksum?: StoredPartChecksum }> {
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      throw new BadRequestException('partNumber must be 1..10000');
    }
    if (declaredContentLength !== undefined) {
      this.assertAllowedPartSize(declaredContentLength);
    }
    const up = await this.getActiveUpload(bucket, uploadId);
    const partDir = this.partDir(uploadId);
    await fs.mkdir(partDir, { recursive: true });
    const partPath = path.join(partDir, `${partNumber}.part`);
    // Write to a temp name first: a failed or corrupted retry must not destroy a good earlier part.
    const tmpPath = `${partPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    let bytesWritten: number;
    let checksum: StoredPartChecksum | undefined;
    try {
      ({ bytesWritten } = await streamToFile(
        options?.pipeline ? options.pipeline.stream : source,
        tmpPath,
        s3MultipartMaxPartBytes(),
        partNumber === 1 ? STREAM_UPLOAD_VALIDATION : undefined,
      ));
      checksum = options?.pipeline?.verify().checksum;
      if (bytesWritten === 0) {
        throw new BadRequestException('part is empty');
      }
      await fs.rename(tmpPath, partPath);
    } catch (e) {
      await fs.unlink(tmpPath).catch(() => {});
      throw e;
    }
    const etag = await md5HexOfFile(partPath);
    await this.writePartChecksum(partPath, checksum);
    const existing = await this.parts.findOne({
      where: { uploadRefId: up.id, partNumber },
    });
    if (existing) {
      existing.size = bytesWritten;
      existing.etag = etag;
      existing.partPath = partPath;
      await this.parts.save(existing);
    } else {
      await this.parts.save(
        this.parts.create({
          uploadRefId: up.id,
          partNumber,
          size: bytesWritten,
          etag,
          partPath,
        }),
      );
    }
    return { etag, size: bytesWritten, checksum };
  }

  /** Part checksums live beside the part file (no schema change; removed with the part directory). */
  private async writePartChecksum(
    partPath: string,
    checksum: StoredPartChecksum | undefined,
  ): Promise<void> {
    const p = `${partPath}.json`;
    if (!checksum) {
      await fs.unlink(p).catch(() => {});
      return;
    }
    await fs.writeFile(p, JSON.stringify(checksum), { mode: 0o600 });
  }

  private async readPartChecksum(
    partPath: string,
  ): Promise<StoredPartChecksum | undefined> {
    try {
      const j = JSON.parse(
        await fs.readFile(`${partPath}.json`, 'utf8'),
      ) as StoredPartChecksum;
      if (
        ['crc32', 'crc32c', 'sha1', 'sha256'].includes(j.algorithm) &&
        typeof j.value === 'string'
      ) {
        return { algorithm: j.algorithm, value: j.value };
      }
    } catch {
      /* none stored */
    }
    return undefined;
  }

  /**
   * Lists uploaded parts for one upload session.
   */
  async listParts(
    bucket: string,
    uploadId: string,
  ): Promise<{
    upload: MultipartUploadEntity;
    parts: (MultipartPartEntity & { checksum?: StoredPartChecksum })[];
  }> {
    const up = await this.getUpload(bucket, uploadId);
    const parts = await this.parts.find({
      where: { uploadRefId: up.id },
      order: { partNumber: 'ASC' },
    });
    const withChecksums = await Promise.all(
      parts.map(async (p) =>
        Object.assign(p, { checksum: await this.readPartChecksum(p.partPath) }),
      ),
    );
    return { upload: up, parts: withChecksums };
  }

  /**
   * Completes multipart upload by stitching parts and writing final object.
   */
  async complete(
    bucket: string,
    uploadId: string,
    key: string,
    orderedPartNumbers: number[],
    options?: {
      /** ETags the client listed per part number (unquoted, lower case); a mismatch is InvalidPart. */
      expectedEtags?: Map<number, string>;
      preconditions?: WritePreconditions;
    },
  ): Promise<{ key: string; size: number; etag: string }> {
    const up = await this.getActiveUpload(bucket, uploadId);
    if (up.objectKey !== key.replace(/^\/+/, '')) {
      throw new BadRequestException('key mismatch');
    }
    const rows = await this.parts.find({
      where: { uploadRefId: up.id },
      order: { partNumber: 'ASC' },
    });
    if (!rows.length) throw new BadRequestException('no parts uploaded');
    const nums = rows.map((p) => p.partNumber);
    if (
      orderedPartNumbers.length !== nums.length ||
      orderedPartNumbers.some((n, i) => n !== nums[i])
    ) {
      throw new BadRequestException('partNumbers mismatch');
    }
    for (const row of rows) {
      const wanted = options?.expectedEtags?.get(row.partNumber);
      if (wanted !== undefined && wanted !== row.etag.toLowerCase()) {
        throw new InvalidPartError(
          `One or more of the specified parts could not be found or the ETag of part ${row.partNumber} does not match`,
        );
      }
    }
    const fullPath = this.storage.resolveSafe(bucket, up.objectKey);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    const plainTempPath = uniqueSiblingTempPath(fullPath, 'multipart');
    const hash = crypto.createHash('md5');
    let total: number;
    // S3 multipart ETag: md5 of the concatenated binary part md5s, then -N.
    const partDigests = crypto.createHash('md5');
    for (const row of rows) partDigests.update(Buffer.from(row.etag, 'hex'));
    // Also for a single part: Amazon S3 reports md5-of-md5 followed by -1 for a one-part multipart upload.
    const multipartEtag = `${partDigests.digest('hex')}-${rows.length}`;
    try {
      const result = await streamToFile(
        Readable.from(this.readPartChunks(rows, hash)),
        plainTempPath,
        Number.MAX_SAFE_INTEGER,
        STREAM_UPLOAD_VALIDATION,
      );
      total = result.bytesWritten;
      const pending = await this.storage.peekPendingUploadMeta(
        bucket,
        uploadId,
      );
      await this.storage.publishWithPreconditions(
        bucket,
        up.objectKey,
        plainTempPath,
        pending,
        options?.preconditions,
        multipartEtag,
      );
    } catch (error) {
      await fs.unlink(plainTempPath).catch(() => {});
      throw error;
    }
    await this.storage.discardPendingUploadMeta(bucket, uploadId);
    up.status = 'completed';
    await this.uploads.save(up);
    await this.cleanupUploadParts(up.id, uploadId);
    return {
      key: up.objectKey,
      size: total,
      etag: multipartEtag,
    };
  }

  /**
   * Streams ordered part files while updating the completed-object MD5 digest.
   * @param rows - Multipart part metadata in completion order.
   * @param hash - Incremental MD5 hash for the completed plaintext object.
   * @returns Async sequence of bounded file chunks.
   */
  private async *readPartChunks(
    rows: MultipartPartEntity[],
    hash: crypto.Hash,
  ): AsyncGenerator<Buffer> {
    for (const part of rows) {
      for await (const chunk of fsSync.createReadStream(part.partPath)) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buffer);
        yield buffer;
      }
    }
  }

  /**
   * Aborts multipart upload and removes temporary parts.
   */
  async abort(bucket: string, uploadId: string): Promise<void> {
    const up = await this.getUpload(bucket, uploadId);
    up.status = 'aborted';
    await this.uploads.save(up);
    await this.cleanupUploadParts(up.id, uploadId);
    await this.storage.discardPendingUploadMeta(bucket, uploadId);
  }

  /**
   * Lists active uploads for one bucket.
   */
  async listActiveUploads(bucket: string): Promise<MultipartUploadEntity[]> {
    return this.uploads.find({
      where: { bucket, status: 'in_progress' },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Ids of every upload that still has a row (any status), so staging directories of unknown uploads can be
   * recognised as orphans.
   */
  async knownUploadIds(): Promise<Set<string>> {
    const rows = await this.uploads.find({ select: { uploadId: true } });
    return new Set(rows.map((r) => r.uploadId));
  }

  /**
   * ListMultipartUploads: the open (in progress) uploads of a bucket, one page.
   * @param bucket - Bucket name; the caller has checked that it exists and may be listed.
   * @param opts - S3 prefix, delimiter, key-marker, upload-id-marker and max-uploads.
   */
  async listOpenUploads(
    bucket: string,
    opts: {
      prefix?: string;
      delimiter?: string;
      keyMarker?: string;
      uploadIdMarker?: string;
      maxUploads: number;
    },
  ): Promise<UploadsPage> {
    const qb = this.uploads
      .createQueryBuilder('u')
      .where('u.bucket = :bucket', { bucket })
      .andWhere('u.status = :status', { status: 'in_progress' });
    if (opts.prefix) {
      const like = opts.prefix.replace(/[\\%_]/g, (c) => `\\${c}`) + '%';
      qb.andWhere("u.object_key LIKE :like ESCAPE '\\'", { like });
    }
    const rows = await qb.getMany();
    return pageOpenUploads(
      rows.map((r) => ({
        key: r.objectKey,
        uploadId: r.uploadId,
        initiated: r.createdAt,
        seq: r.id,
      })),
      opts,
    );
  }

  /**
   * Aborts stale in-progress uploads.
   */
  async abortOlderThan(days: number): Promise<number> {
    if (days < 1) return 0;
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const stale = await this.uploads
      .createQueryBuilder('u')
      .where('u.status = :status', { status: 'in_progress' })
      .andWhere('u.created_at < :cutoff', { cutoff: cutoff.toISOString() })
      .getMany();
    for (const up of stale) {
      up.status = 'aborted';
      await this.uploads.save(up);
      await this.cleanupUploadParts(up.id, up.uploadId);
      await this.storage.discardPendingUploadMeta(up.bucket, up.uploadId);
    }
    return stale.length;
  }

  /**
   * Returns one active upload in bucket.
   */
  private async getActiveUpload(
    bucket: string,
    uploadId: string,
  ): Promise<MultipartUploadEntity> {
    const up = await this.getUpload(bucket, uploadId);
    if (up.status !== 'in_progress') {
      throw new BadRequestException(`upload is ${up.status}`);
    }
    return up;
  }

  /**
   * Returns one upload in bucket.
   */
  private async getUpload(
    bucket: string,
    uploadId: string,
  ): Promise<MultipartUploadEntity> {
    const up = await this.uploads.findOne({ where: { bucket, uploadId } });
    if (!up) throw new NotFoundException('Upload not found');
    return up;
  }

  /**
   * Returns temporary directory path for one upload id.
   */
  private partDir(uploadId: string): string {
    return path.join(this.storage.getRoot(), '.lv-s3', 'multipart', uploadId);
  }

  /**
   * Rejects non-positive or over-limit part sizes while allowing small final parts.
   * @param size - Declared multipart part size in bytes.
   * @returns Nothing when the size is allowed.
   */
  private assertAllowedPartSize(size: number): void {
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new BadRequestException('part size must be a positive integer');
    }
    const maximum = s3MultipartMaxPartBytes();
    if (size > maximum) {
      throw new BadRequestException(
        `part size exceeds maximum of ${maximum} bytes`,
      );
    }
    if (size < s3MultipartMinPartBytes()) {
      return;
    }
  }

  /**
   * Deletes temporary parts and rows for one upload.
   */
  private async cleanupUploadParts(
    uploadRefId: number,
    uploadId: string,
  ): Promise<void> {
    await this.parts.delete({ uploadRefId });
    await fs.rm(this.partDir(uploadId), { recursive: true, force: true });
  }
}
