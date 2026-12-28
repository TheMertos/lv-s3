/**
 * Pure helpers for HTTP Range and conditional requests on object GET/HEAD
 * (RFC 9110 sections 13 and 14, with Amazon S3 behaviour where it differs).
 */

export type ByteRange = { start: number; end: number };

export type RangeResult =
  /** No Range header, or one that S3 ignores (unit other than bytes, multi-range, malformed). */
  | { kind: 'none' }
  | { kind: 'range'; range: ByteRange }
  | { kind: 'unsatisfiable' };

/**
 * Parses a Range header for an object of the given size.
 * Single `bytes=a-b`, `bytes=a-` and suffix `bytes=-n` are served; anything else is ignored
 * (full 200 response), as S3 does for multiple ranges. A well-formed range that starts
 * beyond the object is unsatisfiable (416).
 * @param header - Raw Range header value.
 * @param size - Object size in bytes.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): RangeResult {
  if (!header) return { kind: 'none' };
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return { kind: 'none' };
  const [, first, last] = m;
  if (first === '' && last === '') return { kind: 'none' };
  if (first === '') {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix)) return { kind: 'none' };
    if (suffix === 0 || size === 0) return { kind: 'unsatisfiable' };
    return {
      kind: 'range',
      range: { start: Math.max(0, size - suffix), end: size - 1 },
    };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start)) return { kind: 'none' };
  let end = last === '' ? Number.MAX_SAFE_INTEGER : Number(last);
  if (!Number.isSafeInteger(end)) return { kind: 'none' };
  if (end < start) return { kind: 'none' };
  if (start >= size) return { kind: 'unsatisfiable' };
  end = Math.min(end, size - 1);
  return { kind: 'range', range: { start, end } };
}

/** Strips weak prefix and quotes of an entity tag for comparison. */
function opaqueTag(tag: string): string {
  return tag
    .trim()
    .replace(/^W\//, '')
    .replace(/^"(.*)"$/, '$1');
}

/**
 * Compares an If-Match / If-None-Match list with the current ETag.
 * @param header - Raw header value (comma separated tags or `*`).
 * @param etag - Current ETag WITHOUT quotes.
 * @returns true when any listed tag (or `*`) matches.
 */
export function etagListMatches(header: string, etag: string): boolean {
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  return trimmed
    .split(',')
    .map(opaqueTag)
    .some((t) => t !== '' && t === etag);
}

/** Parses an HTTP date; returns epoch seconds or undefined if it is not a valid date. */
export function parseHttpDateSeconds(
  value: string | undefined,
): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

export type PreconditionOutcome =
  | 'proceed'
  | 'not-modified'
  | 'precondition-failed';

export type ConditionalHeaders = {
  ifMatch?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
  ifUnmodifiedSince?: string;
};

/**
 * Evaluates conditional headers in RFC 9110 order for GET/HEAD.
 * 1 If-Match (fail 412), 2 If-Unmodified-Since when no If-Match (fail 412),
 * 3 If-None-Match (match: 304), 4 If-Modified-Since when no If-None-Match (not newer: 304).
 * @param h - Request header values.
 * @param etag - Current ETag without quotes.
 * @param mtimeSeconds - Last-Modified of the object in epoch seconds (HTTP date resolution).
 */
export function evaluatePreconditions(
  h: ConditionalHeaders,
  etag: string,
  mtimeSeconds: number,
): PreconditionOutcome {
  if (h.ifMatch !== undefined) {
    if (!etagListMatches(h.ifMatch, etag)) return 'precondition-failed';
  } else {
    const unmodified = parseHttpDateSeconds(h.ifUnmodifiedSince);
    if (unmodified !== undefined && mtimeSeconds > unmodified) {
      return 'precondition-failed';
    }
  }
  if (h.ifNoneMatch !== undefined) {
    if (etagListMatches(h.ifNoneMatch, etag)) return 'not-modified';
  } else {
    const since = parseHttpDateSeconds(h.ifModifiedSince);
    if (since !== undefined && mtimeSeconds <= since) return 'not-modified';
  }
  return 'proceed';
}

/**
 * If-Range: the Range is honoured only when the validator still matches the object.
 * @param ifRange - Raw If-Range header (entity tag or HTTP date), if any.
 * @param etag - Current ETag without quotes.
 * @param mtimeSeconds - Last-Modified in epoch seconds.
 */
export function ifRangeAllowsRange(
  ifRange: string | undefined,
  etag: string,
  mtimeSeconds: number,
): boolean {
  if (ifRange === undefined) return true;
  const v = ifRange.trim();
  if (v.startsWith('"') || v.startsWith('W/')) {
    // weak validators never satisfy If-Range (strong comparison)
    return !v.startsWith('W/') && opaqueTag(v) === etag;
  }
  const date = parseHttpDateSeconds(v);
  return date !== undefined && date === mtimeSeconds;
}
