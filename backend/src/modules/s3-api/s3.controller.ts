import {
  All,
  BadRequestException,
  Controller,
  NotFoundException,
  Req,
  Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { StorageService } from '../storage/storage.service';
import { MultipartService } from '../multipart/multipart.service';
import { IamPolicyService } from '../iam/iam-policy.service';
import {
  MalwareDetectedError,
  MalwareScanFailedError,
} from '../malware/malware-errors';
import { s3MaxSinglePutBytes } from '../../config/s3-upload-limits';
import {
  chooseStoredContentType,
  contentTypeFromBytes,
  contentTypeFromKey,
  dispositionType,
  dispositionWithFilename,
  isActiveContentType,
  isGenericContentType,
  isInlineSafeContentType,
  normalizeCacheControl,
  normalizeContentDisposition,
  normalizeContentType,
  OCTET_STREAM,
  withDefaultCharset,
} from '../../common/content-type';
import {
  evaluatePreconditions,
  ifRangeAllowsRange,
  parseRange,
} from '../../common/http-object';
import type { ObjectMeta } from '../storage/storage.service';
import {
  filterBucketsForPrincipal,
  type S3AuthedRequest,
} from './s3-access.types';

/**
 * Path-style S3: GET /, PUT /bucket, GET /bucket?list-type=2, GET|PUT|HEAD|DELETE /bucket/key/...
 * Multipart: POST ?uploads, PUT ?partNumber&uploadId, POST ?uploadId (complete), DELETE ?uploadId, GET ?uploadId (list parts).
 */
@Controller()
export class S3Controller {
  constructor(
    private readonly storage: StorageService,
    private readonly multipart: MultipartService,
    private readonly iam: IamPolicyService,
  ) {}

  @All('*')
  async handle(@Req() req: Request, @Res() res: Response) {
    const pathname = (req.path || '/').replace(/^\//, '');
    const segments = pathname.split('/').filter(Boolean);
    const method = req.method;

    if (segments.length === 0) {
      if (method === 'GET') {
        const all = await this.storage.listBuckets();
        const meta = (req as S3AuthedRequest).s3AccessMeta;
        let buckets = filterBucketsForPrincipal(all, meta);
        if (meta && !meta.isAdmin && meta.serviceAccountId != null) {
          const listable: typeof buckets = [];
          for (const b of buckets) {
            const ok = await this.iam.canListBucket({
              serviceAccountId: meta.serviceAccountId,
              allowedBuckets: meta.allowedBuckets,
              bucket: b.name,
            });
            if (ok) listable.push(b);
          }
          buckets = listable;
        }
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Owner><ID>lv</ID><DisplayName>lv</DisplayName></Owner>
  <Buckets>${buckets.map((b) => `<Bucket><Name>${escapeXml(b.name)}</Name><CreationDate>${toAmzTime(b.creationDate)}</CreationDate></Bucket>`).join('')}</Buckets>
</ListAllMyBucketsResult>`;
        return res.type('application/xml').send(xml);
      }
      return res
        .status(405)
        .type('application/xml')
        .send(err('MethodNotAllowed', 'Method not allowed'));
    }

    const bucket = segments[0];
    const key = segments.slice(1).join('/');

    if (segments.length === 1) {
      if (method === 'HEAD') {
        const exists = await this.storage.bucketExistsOnDisk(bucket);
        if (!exists) {
          return res
            .status(404)
            .type('application/xml')
            .send(err('NoSuchBucket', 'No such bucket'));
        }
        return res.status(200).end();
      }
      if (method === 'PUT') {
        await this.storage.createBucket(bucket);
        return res.status(200).end();
      }
      if (method === 'DELETE') {
        const exists = await this.storage.bucketExistsOnDisk(bucket);
        if (!exists) {
          return res
            .status(404)
            .type('application/xml')
            .send(err('NoSuchBucket', 'No such bucket'));
        }
        const empty = await this.storage.isBucketEmpty(bucket);
        if (!empty) {
          return res
            .status(409)
            .type('application/xml')
            .send(
              err(
                'BucketNotEmpty',
                'The bucket you tried to delete is not empty',
              ),
            );
        }
        await this.storage.deleteBucket(bucket);
        return res.status(204).end();
      }
      if (method === 'GET' && req.query['list-type'] === '2') {
        const prefix = String(req.query.prefix ?? '');
        const delimiter = String(req.query.delimiter ?? '');
        const maxKeys = Math.min(Number(req.query['max-keys']) || 1000, 1000);
        const continuationToken = String(
          req.query['continuation-token'] ?? req.query['start-after'] ?? '',
        );
        const { objects, commonPrefixes, isTruncated, nextContinuationToken } =
          await this.storage.listObjects(bucket, {
            prefix,
            delimiter,
            maxKeys,
            startAfter: continuationToken || undefined,
          });
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${escapeXml(bucket)}</Name>
  <Prefix>${escapeXml(prefix)}</Prefix>
  <KeyCount>${objects.length + commonPrefixes.length}</KeyCount>
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${isTruncated}</IsTruncated>
  ${nextContinuationToken ? `<NextContinuationToken>${escapeXml(nextContinuationToken)}</NextContinuationToken>` : ''}
  ${commonPrefixes.map((p) => `<CommonPrefixes><Prefix>${escapeXml(p)}</Prefix></CommonPrefixes>`).join('')}
  ${objects.map((o) => `<Contents><Key>${escapeXml(o.key)}</Key><LastModified>${toAmzTime(o.lastModified)}</LastModified><Size>${o.size}</Size><ETag>&quot;${o.etag}&quot;</ETag><StorageClass>STANDARD</StorageClass></Contents>`).join('')}
</ListBucketResult>`;
        return res.type('application/xml').send(xml);
      }
      return res
        .status(404)
        .type('application/xml')
        .send(err('NoSuchBucket', 'No such bucket'));
    }

    if (method === 'PUT' && isAwsChunkedUpload(req)) {
      // Storing the chunk framing as the object would silently corrupt it: refuse (S3 clients can
      // fall back to a plain body with Content-Length, e.g. AWS_REQUEST_CHECKSUM_CALCULATION=when_required).
      return res
        .status(501)
        .type('application/xml')
        .send(
          err(
            'NotImplemented',
            'aws-chunked / STREAMING-* payload signing is not supported; send a plain body with Content-Length',
          ),
        );
    }

    if (method === 'PUT' && req.headers['x-amz-copy-source'] !== undefined) {
      return res
        .status(501)
        .type('application/xml')
        .send(
          err('NotImplemented', 'CopyObject / UploadPartCopy is not supported'),
        );
    }

    const uploadId =
      req.query.uploadId !== undefined ? String(req.query.uploadId) : undefined;
    const hasUploads = 'uploads' in req.query;
    const partNumberRaw = req.query.partNumber;
    const partNumber =
      partNumberRaw !== undefined
        ? parseInt(String(partNumberRaw), 10)
        : undefined;

    if (uploadId || hasUploads) {
      const mp = await this.handleMultipart(
        method,
        bucket,
        key,
        uploadId,
        hasUploads,
        partNumber,
        req,
        res,
      );
      if (mp) return mp;
    }

    if (method === 'GET' || method === 'HEAD') {
      return this.serveObject(req, res, bucket, key, method);
    }
    if (method === 'PUT') {
      try {
        const meta = metaFromRequestHeaders(req, key);
        const stored = await this.storage.putObjectFromStream(
          bucket,
          key,
          req,
          s3MaxSinglePutBytes(),
          meta,
        );
        res.setHeader('ETag', `"${stored.etag}"`);
      } catch (e) {
        if (e instanceof MalwareDetectedError) {
          return res
            .status(403)
            .type('application/xml')
            .send(err('AccessDenied', 'malware detected'));
        }
        if (e instanceof MalwareScanFailedError) {
          return res
            .status(503)
            .type('application/xml')
            .send(err('ServiceUnavailable', 'malware scan failed'));
        }
        if (isLimitExceeded(e)) {
          return res
            .status(400)
            .type('application/xml')
            .send(
              err(
                'EntityTooLarge',
                'Object exceeds S3_MAX_SINGLE_PUT_BYTES; use multipart',
              ),
            );
        }
        if (e instanceof BadRequestException) {
          return res
            .status(400)
            .type('application/xml')
            .send(err('InvalidRequest', badRequestMessage(e)));
        }
        throw e;
      }
      return res.status(200).end();
    }
    if (method === 'DELETE') {
      await this.storage.deleteObject(bucket, key);
      return res.status(204).end();
    }
    return res.status(405).end();
  }

  /**
   * GET/HEAD of one object: Content-Type resolution, safe disposition, ETag, Last-Modified,
   * conditional requests, single byte ranges and S3 response-* overrides.
   */
  private async serveObject(
    req: Request,
    res: Response,
    bucket: string,
    key: string,
    method: string,
  ): Promise<Response | undefined> {
    let info: Awaited<ReturnType<StorageService['getObjectInfo']>>;
    let stored: ObjectMeta;
    try {
      info = await this.storage.getObjectInfo(bucket, key);
      stored = await this.storage.readObjectMeta(bucket, key);
    } catch {
      return res
        .status(404)
        .type('application/xml')
        .send(err('NoSuchKey', 'The specified key does not exist'));
    }

    // response-* overrides: response-content-type and response-cache-control only for verified requests
    // (a crafted public URL must not be able to change how the bytes are interpreted).
    const authenticated = (req as S3AuthedRequest).s3AccessMeta !== undefined;
    const q = (name: string): string | undefined => {
      const v = req.query[name];
      return typeof v === 'string' ? v : undefined;
    };
    const overrideType = authenticated
      ? normalizeContentType(q('response-content-type'))
      : undefined;
    const overrideDisposition = normalizeContentDisposition(
      q('response-content-disposition'),
    );
    const overrideCache = authenticated
      ? normalizeCacheControl(q('response-cache-control'))
      : undefined;

    // Content-Type: override, stored (when specific), extension, magic bytes, octet-stream.
    let type = overrideType;
    if (
      !type &&
      stored.contentType &&
      !isGenericContentType(stored.contentType)
    ) {
      type = stored.contentType;
    }
    if (!type) type = contentTypeFromKey(key);
    if (!type && info.size > 0) {
      const prefix = await this.storage
        .peekObjectPrefix(bucket, key, 4096)
        .catch(() => undefined);
      if (prefix) type = contentTypeFromBytes(prefix);
    }
    type = type ?? OCTET_STREAM;
    const contentType = withDefaultCharset(type);

    // Disposition: override, stored, else inline for types that are safe to show; never inline for active content.
    const allowActiveInline =
      process.env.S3_ALLOW_ACTIVE_CONTENT_INLINE === 'true';
    const active = isActiveContentType(type) && !allowActiveInline;
    let disposition =
      overrideDisposition ??
      normalizeContentDisposition(stored.contentDisposition);
    if (!disposition && isInlineSafeContentType(type)) {
      disposition = dispositionWithFilename('inline', key);
    }
    if (active && (!disposition || dispositionType(disposition) === 'inline')) {
      disposition = dispositionWithFilename('attachment', key);
    }

    const mtimeSeconds = Math.floor(info.mtime.getTime() / 1000);
    const etagHeader = `"${info.etag}"`;
    res.setHeader('Content-Type', contentType);
    res.setHeader('ETag', etagHeader);
    res.setHeader('Last-Modified', new Date(mtimeSeconds * 1000).toUTCString());
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // No stored value: revalidate every time (ETag/Last-Modified make that cheap) and never let a
    // shared cache keep a private object.
    const isPublic = await this.storage
      .isBucketPublicRead(bucket)
      .catch(() => false);
    const cacheControl =
      overrideCache ??
      normalizeCacheControl(stored.cacheControl) ??
      `${isPublic ? 'public' : 'private'}, max-age=0, must-revalidate`;
    if (cacheControl) res.setHeader('Cache-Control', cacheControl);
    if (disposition) res.setHeader('Content-Disposition', disposition);
    if (active) {
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    }

    const header = (name: string): string | undefined => {
      const v = req.headers[name];
      return typeof v === 'string' ? v : undefined;
    };
    const outcome = evaluatePreconditions(
      {
        ifMatch: header('if-match'),
        ifNoneMatch: header('if-none-match'),
        ifModifiedSince: header('if-modified-since'),
        ifUnmodifiedSince: header('if-unmodified-since'),
      },
      info.etag,
      mtimeSeconds,
    );
    if (outcome === 'not-modified') {
      return res.status(304).end();
    }
    if (outcome === 'precondition-failed') {
      res.removeHeader('Content-Type');
      return res
        .status(412)
        .type('application/xml')
        .send(
          err(
            'PreconditionFailed',
            'At least one of the pre-conditions you specified did not hold',
          ),
        );
    }

    let range: { start: number; end: number } | undefined;
    const rangeHeader = header('range');
    if (
      rangeHeader &&
      ifRangeAllowsRange(header('if-range'), info.etag, mtimeSeconds)
    ) {
      const parsed = parseRange(rangeHeader, info.size);
      if (parsed.kind === 'unsatisfiable') {
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
        res.setHeader('Content-Range', `bytes */${info.size}`);
        return res
          .status(416)
          .type('application/xml')
          .send(err('InvalidRange', 'The requested range is not satisfiable'));
      }
      if (parsed.kind === 'range') range = parsed.range;
    }

    const length = range ? range.end - range.start + 1 : info.size;
    res.setHeader('Content-Length', String(length));
    if (range) {
      res.setHeader(
        'Content-Range',
        `bytes ${range.start}-${range.end}/${info.size}`,
      );
      res.status(206);
    } else {
      res.status(200);
    }
    if (method === 'HEAD' || length === 0) {
      return res.end();
    }
    try {
      const { stream } = await this.storage.getObjectStream(bucket, key, range);
      res.on('close', () => stream.destroy());
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch {
      if (!res.headersSent) {
        for (const h of [
          'Content-Length',
          'Content-Range',
          'Content-Disposition',
          'Content-Security-Policy',
          'ETag',
          'Last-Modified',
          'Accept-Ranges',
          'Cache-Control',
        ]) {
          res.removeHeader(h);
        }
        return res
          .status(404)
          .type('application/xml')
          .send(err('NoSuchKey', 'The specified key does not exist'));
      }
      res.destroy();
    }
    return undefined;
  }

  /**
   * Handles S3-native multipart upload sub-operations when query params indicate multipart.
   * @returns Response if handled; undefined to fall through to normal object ops.
   */
  private async handleMultipart(
    method: string,
    bucket: string,
    key: string,
    uploadId: string | undefined,
    hasUploads: boolean,
    partNumber: number | undefined,
    req: Request,
    res: Response,
  ): Promise<Response | undefined> {
    try {
      if (method === 'POST' && hasUploads && !uploadId) {
        const up = await this.multipart.initiate(
          bucket,
          key,
          undefined,
          undefined,
          metaFromRequestHeaders(req, key),
        );
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>${escapeXml(up.bucket)}</Bucket>
  <Key>${escapeXml(up.objectKey)}</Key>
  <UploadId>${escapeXml(up.uploadId)}</UploadId>
</InitiateMultipartUploadResult>`;
        return res.type('application/xml').send(xml);
      }

      if (method === 'PUT' && uploadId && partNumber !== undefined) {
        const contentLengthHeader = req.headers['content-length'];
        const declaredContentLength =
          typeof contentLengthHeader === 'string' &&
          /^\d+$/.test(contentLengthHeader)
            ? Number(contentLengthHeader)
            : undefined;
        const { etag } = await this.multipart.uploadPartFromStream(
          bucket,
          uploadId,
          partNumber,
          req,
          declaredContentLength,
        );
        const quoted = `"${etag}"`;
        res.setHeader('ETag', quoted);
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ETag>${escapeXml(quoted)}</ETag>`;
        return res.type('application/xml').send(xml);
      }

      if (method === 'POST' && uploadId && !hasUploads) {
        const body = await readRequestBodyLimited(req, 1024 * 1024);
        const xmlBody = body.length ? body.toString('utf8') : '';
        let partNumbers = parseCompleteMultipartXml(xmlBody);
        if (!partNumbers.length) {
          const listed = await this.multipart.listParts(bucket, uploadId);
          partNumbers = listed.parts.map((p) => p.partNumber);
        }
        const result = await this.multipart.complete(
          bucket,
          uploadId,
          key,
          partNumbers,
        );
        const quoted = `"${result.etag}"`;
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Location>/${escapeXml(bucket)}/${escapeXml(result.key)}</Location>
  <Bucket>${escapeXml(bucket)}</Bucket>
  <Key>${escapeXml(result.key)}</Key>
  <ETag>${escapeXml(quoted)}</ETag>
</CompleteMultipartUploadResult>`;
        return res.type('application/xml').send(xml);
      }

      if (method === 'DELETE' && uploadId) {
        await this.multipart.abort(bucket, uploadId);
        return res.status(204).end();
      }

      if (method === 'GET' && uploadId) {
        const maxParts = Math.min(Number(req.query['max-parts']) || 1000, 1000);
        const partNumberMarker = Number(req.query['part-number-marker']) || 0;
        const { upload, parts } = await this.multipart.listParts(
          bucket,
          uploadId,
        );
        const filtered = parts.filter((p) => p.partNumber > partNumberMarker);
        const slice = filtered.slice(0, maxParts);
        const isTruncated = filtered.length > slice.length;
        const nextMarker =
          isTruncated && slice.length > 0
            ? slice[slice.length - 1].partNumber
            : undefined;
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>${escapeXml(upload.bucket)}</Bucket>
  <Key>${escapeXml(upload.objectKey)}</Key>
  <UploadId>${escapeXml(upload.uploadId)}</UploadId>
  <PartNumberMarker>${partNumberMarker}</PartNumberMarker>
  ${nextMarker !== undefined ? `<NextPartNumberMarker>${nextMarker}</NextPartNumberMarker>` : ''}
  <MaxParts>${maxParts}</MaxParts>
  <IsTruncated>${isTruncated}</IsTruncated>
  ${slice
    .map(
      (p) =>
        `<Part><PartNumber>${p.partNumber}</PartNumber><LastModified>${toAmzTime(p.createdAt ?? new Date())}</LastModified><ETag>&quot;${escapeXml(p.etag)}&quot;</ETag><Size>${p.size}</Size></Part>`,
    )
    .join('')}
</ListPartsResult>`;
        return res.type('application/xml').send(xml);
      }
    } catch (e) {
      return mapMultipartError(res, e);
    }

    if (hasUploads || uploadId) {
      return res
        .status(405)
        .type('application/xml')
        .send(err('MethodNotAllowed', 'Method not allowed'));
    }
    return undefined;
  }
}

/**
 * Extracts PartNumber values from CompleteMultipartUpload XML body.
 */
function parseCompleteMultipartXml(xml: string): number[] {
  const parts: number[] = [];
  const re = /<PartNumber>\s*(\d+)\s*<\/PartNumber>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    parts.push(parseInt(m[1], 10));
  }
  return parts;
}

/**
 * Maps multipart service exceptions to S3 XML error responses.
 */
function mapMultipartError(res: Response, e: unknown): Response {
  if (e instanceof MalwareDetectedError) {
    return res
      .status(403)
      .type('application/xml')
      .send(err('AccessDenied', 'malware detected'));
  }
  if (e instanceof MalwareScanFailedError) {
    return res
      .status(503)
      .type('application/xml')
      .send(err('ServiceUnavailable', 'malware scan failed'));
  }
  if (isLimitExceeded(e)) {
    return res
      .status(400)
      .type('application/xml')
      .send(err('EntityTooLarge', 'Upload exceeds the configured size limit'));
  }
  if (e instanceof NotFoundException) {
    return res
      .status(404)
      .type('application/xml')
      .send(err('NoSuchUpload', 'The specified upload does not exist'));
  }
  if (e instanceof BadRequestException) {
    return res
      .status(400)
      .type('application/xml')
      .send(err('InvalidRequest', badRequestMessage(e)));
  }
  throw e;
}

/**
 * Extracts a stable message from a Nest bad-request exception.
 * @param exception - Bad-request exception to serialize.
 * @returns Human-readable error message.
 */
function badRequestMessage(exception: BadRequestException): string {
  const response = exception.getResponse();
  if (
    typeof response === 'object' &&
    response !== null &&
    'message' in response
  ) {
    const message = (response as { message: string | string[] }).message;
    return Array.isArray(message) ? message.join(', ') : String(message);
  }
  return exception.message;
}

/**
 * Reads a small request body into memory while enforcing a byte limit.
 * @param source - Incoming request stream.
 * @param maxBytes - Maximum accepted body size.
 * @returns Buffered request body.
 */
async function readRequestBodyLimited(
  source: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  for await (const chunk of source) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytesRead += buffer.length;
    if (bytesRead > maxBytes) {
      throw Object.assign(new Error('Payload too large'), {
        code: 'LIMIT_EXCEEDED',
      });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytesRead);
}

/**
 * Identifies bounded-stream size errors without depending on an Error subclass.
 * @param error - Unknown caught value.
 * @returns Whether the value carries the stream limit error code.
 */
function isLimitExceeded(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'LIMIT_EXCEEDED'
  );
}

function toAmzTime(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function escapeXml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function err(code: string, msg: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${escapeXml(msg)}</Message></Error>`;
}

/**
 * Metadata a client may set on PutObject / CreateMultipartUpload. Malformed values are dropped,
 * never reflected: header injection and unbounded values cannot reach the stored metadata.
 */
function metaFromRequestHeaders(req: Request, key: string): ObjectMeta {
  const one = (name: string): string | undefined => {
    const v = req.headers[name];
    return typeof v === 'string' ? v : undefined;
  };
  const meta: ObjectMeta = {};
  const contentType = chooseStoredContentType(one('content-type'), key);
  if (contentType) meta.contentType = contentType;
  const disposition = normalizeContentDisposition(one('content-disposition'));
  if (disposition) meta.contentDisposition = disposition;
  const cache = normalizeCacheControl(one('cache-control'));
  if (cache) meta.cacheControl = cache;
  return meta;
}

/**
 * True for uploads that use the aws-chunked content encoding (STREAMING-* payload hashes), whose
 * body carries chunk framing and trailers that this server does not decode.
 */
function isAwsChunkedUpload(req: Request): boolean {
  const sha = String(req.headers['x-amz-content-sha256'] ?? '');
  const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase();
  return sha.startsWith('STREAMING-') || encoding.includes('aws-chunked');
}
