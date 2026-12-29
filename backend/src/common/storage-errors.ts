/**
 * One place that turns filesystem errors into S3 errors, so PutObject, UploadPart, CopyObject and
 * CompleteMultipartUpload answer a full disk (or other storage trouble) the same way.
 *
 * Rules:
 * - the answer is a status/code SDKs already know how to handle (503 is retried with backoff);
 * - the original message is NEVER copied: it contains absolute paths of the data directory;
 * - unknown errors return undefined so the caller keeps its own handling.
 */
export type MappedStorageError = {
  status: number;
  code: string;
  message: string;
  /** Seconds, sent as Retry-After. */
  retryAfterSec?: number;
};

const UNAVAILABLE: MappedStorageError = {
  status: 503,
  code: 'ServiceUnavailable',
  message:
    'The storage backend cannot accept the data right now (out of space or read-only). Please retry later.',
  retryAfterSec: 30,
};

export function mapStorageError(e: unknown): MappedStorageError | undefined {
  if (!(e instanceof Error)) return undefined;
  const code = (e as NodeJS.ErrnoException).code;
  switch (code) {
    case 'ENOSPC':
    case 'EDQUOT':
    case 'EROFS':
      return UNAVAILABLE;
    case 'EMFILE':
    case 'ENFILE':
      return {
        status: 503,
        code: 'SlowDown',
        message: 'Please reduce your request rate.',
        retryAfterSec: 1,
      };
    case 'ENAMETOOLONG':
      return {
        status: 400,
        code: 'KeyTooLongError',
        message: 'Your key is too long',
      };
    case 'ENOTDIR':
    case 'EISDIR':
    case 'EEXIST':
      return {
        status: 409,
        code: 'InvalidRequest',
        message:
          'The key conflicts with an existing object or folder of the same path.',
      };
    case 'EACCES':
    case 'EPERM':
      return {
        status: 500,
        code: 'InternalError',
        message: 'We encountered an internal error. Please try again.',
      };
    default:
      return undefined;
  }
}
