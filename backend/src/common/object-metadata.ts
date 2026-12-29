/**
 * Validation of the metadata a client attaches to an object. Everything here is attacker controlled text that
 * ends up in response headers, so malformed values are DROPPED (never echoed, never "fixed up").
 */

/** S3 allows 2 KB of user-defined metadata (names and values together, header names without the prefix). */
export const MAX_USER_METADATA_BYTES = 2048;

export class MetadataError extends Error {
  readonly status = 400;
  constructor(
    readonly code: 'MetadataTooLarge',
    message: string,
  ) {
    super(message);
  }
}

const META_PREFIX = 'x-amz-meta-';
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/** Visible ASCII and space only: no control characters, no tab, no NUL, no non-ASCII. */
const VALUE_RE = /^[\x20-\x7e]*$/;

type HeaderValue = string | string[] | undefined;

/**
 * Collects `x-amz-meta-*` request headers into `{ name: value }` (names lower-case).
 * @throws MetadataError when the user metadata exceeds 2048 bytes.
 */
export function parseUserMetadata(
  headers: Record<string, HeaderValue>,
): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  let total = 0;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const lower = rawName.toLowerCase();
    if (!lower.startsWith(META_PREFIX)) continue;
    const name = lower.slice(META_PREFIX.length);
    const value = Array.isArray(rawValue) ? rawValue.join(',') : rawValue;
    if (value === undefined || !NAME_RE.test(name) || !VALUE_RE.test(value)) {
      continue;
    }
    total += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (total > MAX_USER_METADATA_BYTES) {
      throw new MetadataError(
        'MetadataTooLarge',
        `Your metadata headers exceed the maximum allowed metadata size (${MAX_USER_METADATA_BYTES} bytes).`,
      );
    }
    out[name] = value;
  }
  return out;
}

/** Response headers for stored user metadata; values are re-validated because the sidecar is a file on disk. */
export function userMetadataHeaders(
  meta: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!meta) return out;
  for (const [name, value] of Object.entries(meta)) {
    if (
      NAME_RE.test(name) &&
      typeof value === 'string' &&
      VALUE_RE.test(value)
    ) {
      out[`${META_PREFIX}${name}`] = value;
    }
  }
  return out;
}

const TOKEN_LIST_RE =
  /^[A-Za-z0-9][A-Za-z0-9._+-]*(\s*,\s*[A-Za-z0-9][A-Za-z0-9._+-]*)*$/;

/** Content-Encoding without `aws-chunked` (an upload framing, never a property of the stored object). */
export function normalizeContentEncoding(
  value: string | undefined,
): string | undefined {
  if (!value || value.length > 100) return undefined;
  if (!TOKEN_LIST_RE.test(value.trim())) return undefined;
  const kept = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'aws-chunked');
  return kept.length ? kept.join(', ') : undefined;
}

const LANGUAGE_RE =
  /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*(\s*,\s*[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*)*$/;

/** Content-Language: a list of language tags. */
export function normalizeContentLanguage(
  value: string | undefined,
): string | undefined {
  if (!value || value.length > 200) return undefined;
  const v = value.trim();
  return LANGUAGE_RE.test(v) ? v : undefined;
}

/** Expires: a valid HTTP date, re-rendered in canonical form. */
export function normalizeExpires(
  value: string | undefined,
): string | undefined {
  if (!value || value.length > 100 || !/^[\x20-\x7e]+$/.test(value))
    return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : new Date(t).toUTCString();
}
