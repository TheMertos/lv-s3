import { InvalidKeyError, parseS3Path } from './s3-path';

/** A client error in CopyObject / UploadPartCopy request headers. */
export class CopySourceError extends Error {
  constructor(
    readonly status: number,
    readonly code:
      | 'InvalidArgument'
      | 'InvalidURI'
      | 'InvalidRequest'
      | 'NotImplemented'
      | 'InvalidRange',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Parses `x-amz-copy-source`: `/bucket/key` or `bucket/key`, URL-encoded (SDKs encode it; the key's own `?` is
 * `%3F`, so a literal `?` starts the query part, of which only `versionId` is defined).
 */
export function parseCopySource(raw: string): { bucket: string; key: string } {
  if (!raw) {
    throw new CopySourceError(
      400,
      'InvalidArgument',
      'Copy source must mention the source bucket and key: sourcebucket/sourcekey',
    );
  }
  const q = raw.indexOf('?');
  let pathPart = q === -1 ? raw : raw.slice(0, q);
  // S3 also accepts the whole value percent-encoded, bucket/key separator included (`bucket%2Fkey`).
  if (!pathPart.replace(/^\/+/, '').includes('/')) {
    pathPart = pathPart.replace(/%2f/i, '/');
  }
  const query = q === -1 ? '' : raw.slice(q + 1);
  if (/(^|&)versionId=/.test(query)) {
    throw new CopySourceError(
      501,
      'NotImplemented',
      'Object versioning is not supported',
    );
  }
  let parsed;
  try {
    parsed = parseS3Path(pathPart.startsWith('/') ? pathPart : `/${pathPart}`);
  } catch (e) {
    if (e instanceof InvalidKeyError) {
      throw new CopySourceError(
        400,
        e.code === 'InvalidURI' ? 'InvalidURI' : 'InvalidArgument',
        e.message,
      );
    }
    throw e;
  }
  if (!parsed.bucket || parsed.key === '' || parsed.key.endsWith('/')) {
    throw new CopySourceError(
      400,
      'InvalidArgument',
      'Copy source must mention the source bucket and key: sourcebucket/sourcekey',
    );
  }
  // The storage layer enforces the same rule again at the filesystem; refuse early with a client error.
  const segs = parsed.key.split('/');
  if (
    segs.some((s) => s === '' || s === '.' || s === '..') ||
    segs[0] === '.lv-s3'
  ) {
    throw new CopySourceError(
      400,
      'InvalidArgument',
      'The copy source key is not allowed',
    );
  }
  return { bucket: parsed.bucket, key: parsed.key };
}

/** `x-amz-copy-source-range`: S3 only accepts an explicit `bytes=first-last` that lies inside the object. */
export function parseCopySourceRange(
  value: string,
  size: number,
): { start: number; end: number } {
  const m = /^bytes=(\d+)-(\d+)$/.exec(value.trim());
  if (!m) {
    throw new CopySourceError(
      400,
      'InvalidArgument',
      'The x-amz-copy-source-range value must be of the form bytes=first-last where first and last are the zero-based offsets of the first and last bytes to copy',
    );
  }
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    end >= size
  ) {
    throw new CopySourceError(
      400,
      'InvalidRequest',
      'The specified copy range is invalid for the source object',
    );
  }
  return { start, end };
}

export type CopyPreconditionHeaders = {
  ifMatch?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
  ifUnmodifiedSince?: string;
};

const norm = (e: string) => e.trim().replace(/^W\//, '').replace(/^"|"$/g, '');

/** x-amz-copy-source-if-*: any failed condition is 412 (a copy never answers 304). */
export function evaluateCopyPreconditions(
  h: CopyPreconditionHeaders,
  etag: string,
  mtimeSeconds: number,
): 'ok' | 'precondition-failed' {
  if (h.ifMatch !== undefined && h.ifMatch.trim() !== '*') {
    const wanted = h.ifMatch.split(',').map(norm);
    if (!wanted.includes(norm(etag))) return 'precondition-failed';
  }
  if (h.ifNoneMatch !== undefined) {
    const list = h.ifNoneMatch.split(',').map(norm);
    if (list.includes('*') || list.includes(norm(etag)))
      return 'precondition-failed';
  }
  if (h.ifUnmodifiedSince !== undefined) {
    const t = Date.parse(h.ifUnmodifiedSince);
    if (!Number.isNaN(t) && mtimeSeconds * 1000 > t)
      return 'precondition-failed';
  }
  if (h.ifModifiedSince !== undefined) {
    const t = Date.parse(h.ifModifiedSince);
    if (!Number.isNaN(t) && mtimeSeconds * 1000 <= t)
      return 'precondition-failed';
  }
  return 'ok';
}
