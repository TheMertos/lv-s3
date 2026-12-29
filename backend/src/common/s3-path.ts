/**
 * Turns the raw request path of a path-style S3 request into bucket and object key.
 *
 * Rules (Amazon S3 behaviour):
 * - every path segment is percent-decoded exactly ONCE ('%2520' is the key text '%20'; '+' stays '+');
 * - the key is the bytes after the bucket, kept verbatim: no normalisation of unicode, no collapsing of '/';
 * - a malformed percent sequence or invalid UTF-8 is an error (InvalidURI), never a best-effort guess.
 *
 * Express exposes `req.path` WITHOUT decoding, so using it directly stores 'ünï.txt' as '%C3%BCn%C3%AF.txt'.
 */
export class InvalidKeyError extends Error {
  constructor(
    readonly code: 'InvalidURI' | 'KeyTooLongError' | 'InvalidArgument',
    message: string,
  ) {
    super(message);
  }
}

/** S3 limit for an object key, in UTF-8 bytes. */
export const MAX_KEY_BYTES = 1024;

function decodeSegment(raw: string): string {
  // decodeURIComponent accepts overlong/invalid UTF-8 sequences differently across engines: validate strictly.
  let out: string;
  try {
    out = decodeURIComponent(raw);
  } catch {
    throw new InvalidKeyError(
      'InvalidURI',
      'The URI contains an invalid percent-encoding or invalid UTF-8',
    );
  }
  if (out.includes('\u0000')) {
    throw new InvalidKeyError(
      'InvalidArgument',
      'The key contains a NUL character',
    );
  }
  return out;
}

export type ParsedS3Path = { bucket: string | undefined; key: string };

/**
 * @param rawPath request path as received (still percent-encoded, without the query string)
 */
export function parseS3Path(rawPath: string): ParsedS3Path {
  const trimmed = rawPath.replace(/^\/+/, '');
  if (trimmed === '') return { bucket: undefined, key: '' };
  const slash = trimmed.indexOf('/');
  const bucketRaw = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const keyRaw = slash === -1 ? '' : trimmed.slice(slash + 1);
  const bucket = decodeSegment(bucketRaw);
  const key = keyRaw.split('/').map(decodeSegment).join('/');
  if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES) {
    throw new InvalidKeyError(
      'KeyTooLongError',
      `Your key is too long (maximum ${MAX_KEY_BYTES} bytes)`,
    );
  }
  return { bucket, key };
}
