import { isLvS3TempName } from '../../common/temp-names';

export class InputError extends Error {
  readonly code = 'invalid_input' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

/** C0 (including NUL, CR, LF, TAB, ESC), DEL and C1 controls. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
/** Bidirectional overrides and isolates, line/paragraph separators, zero-width and BOM characters. */
const SPECIAL_RE = /[\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

const BUCKET_RE = /^[a-z0-9](?:[a-z0-9.-]{1,61})[a-z0-9]$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const MAX_KEY_BYTES = 1024;
/** Mirrors `BUCKET_META_FILENAME` of the storage service (kept here so this module stays free of the storage import). */
const BUCKET_META_FILE = '.lv-s3-bucket.json';

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Bucket name: stricter than the S3 port and the admin DTO (lowercase, 3-63, no `..`, no `.-`, not an IP). */
export function validateBucket(name: unknown): string {
  if (typeof name !== 'string') throw new InputError('bucket must be a string');
  if (name.length < 3 || name.length > 63) {
    throw new InputError('bucket must be 3 to 63 characters');
  }
  if (
    !BUCKET_RE.test(name) ||
    name.includes('..') ||
    name.includes('.-') ||
    name.includes('-.') ||
    IPV4_RE.test(name)
  ) {
    throw new InputError('bucket is not a valid bucket name');
  }
  return name;
}

function checkPath(value: string, what: string, allowEmpty: boolean): void {
  if (value === '') {
    if (allowEmpty) return;
    throw new InputError(`${what} must not be empty`);
  }
  if (CONTROL_RE.test(value) || SPECIAL_RE.test(value)) {
    throw new InputError(`${what} contains a control or formatting character`);
  }
  if (hasLoneSurrogate(value)) {
    throw new InputError(`${what} is not valid Unicode`);
  }
  if (value.includes('\\')) {
    throw new InputError(`${what} must not contain a backslash`);
  }
  if (value.startsWith('/')) {
    throw new InputError(`${what} must not start with a slash`);
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_KEY_BYTES) {
    throw new InputError(`${what} is longer than ${MAX_KEY_BYTES} bytes`);
  }
  const segments = value.split('/');
  const last = segments.length - 1;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '' && i === last && last > 0) continue; // trailing slash = folder marker
    if (seg === '' || seg === '.' || seg === '..') {
      throw new InputError(`${what} has an invalid path segment`);
    }
  }
  if (
    value === BUCKET_META_FILE ||
    value === '.lv-s3' ||
    value.startsWith('.lv-s3/') ||
    isLvS3TempName(segments[last] ?? '')
  ) {
    throw new InputError(`${what} is reserved`);
  }
}

/** Object key under the same rules as the S3 port (`resolveSafe`) plus control and formatting characters. */
export function validateKey(key: unknown): string {
  if (typeof key !== 'string') throw new InputError('key must be a string');
  checkPath(key, 'key', false);
  return key;
}

/** Listing or delete prefix; may be empty. */
export function validatePrefix(prefix: unknown): string {
  if (typeof prefix !== 'string')
    throw new InputError('prefix must be a string');
  checkPath(prefix, 'prefix', true);
  return prefix;
}

/** Label or other free text: printable, bounded, no bidi or formatting characters. */
export function safeText(
  value: unknown,
  opts: { max: number; multiline?: boolean },
): string {
  if (typeof value !== 'string') throw new InputError('text must be a string');
  if (value.length > opts.max) {
    throw new InputError(`text is longer than ${opts.max} characters`);
  }
  const probe = opts.multiline ? value.replace(/[\n\t]/g, '') : value;
  if (
    CONTROL_RE.test(probe) ||
    SPECIAL_RE.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new InputError('text contains a control or formatting character');
  }
  return value;
}

/**
 * Makes a value safe to place in a human-readable sentence: control, bidi and formatting characters become
 * `\\uXXXX`, backslashes are doubled so an escape is never ambiguous, and very long values are cut.
 */
export function escapeForDisplay(value: string, max = 512): string {
  const MARK = '…[truncated]';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (CONTROL_RE.test(ch) || SPECIAL_RE.test(ch)) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else out += ch;
    if (out.length > max) return `${out.slice(0, max - MARK.length)}${MARK}`;
  }
  return out;
}
