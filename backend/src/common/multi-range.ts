import type { ByteRange } from './http-object';

/** More ranges than this make the header ignorable: one small request must not buy a huge response. */
export const MAX_RANGES = 100;

export type RangesResult =
  | { kind: 'none' }
  | { kind: 'ranges'; ranges: ByteRange[] }
  | { kind: 'unsatisfiable' };

/**
 * Parses a Range header with one or more byte ranges (RFC 9110 14.1.2).
 * - the order the client asked for is kept (clients such as PDF viewers rely on it);
 * - an unsatisfiable part is dropped from a set; no satisfiable part at all is 416;
 * - a malformed header, another unit, or an abusive request is IGNORED (full 200), as S3 does.
 *
 * Abuse limits: at most {@link MAX_RANGES} ranges and, in total, no more than twice the object size, so a
 * request like `bytes=0-,0-,0-,...` cannot make the server send the object many times over.
 */
export function parseRanges(
  header: string | undefined,
  size: number,
): RangesResult {
  if (!header) return { kind: 'none' };
  const m = /^\s*bytes\s*=\s*(.+?)\s*$/i.exec(header);
  if (!m) return { kind: 'none' };
  const specs = m[1].split(',').map((s) => s.trim());
  if (specs.length > MAX_RANGES || specs.some((s) => s === '')) {
    return { kind: 'none' };
  }
  const ranges: ByteRange[] = [];
  let anySatisfiable = false;
  for (const spec of specs) {
    const p = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
    if (!p) return { kind: 'none' };
    const [, first, last] = p;
    if (first === '' && last === '') return { kind: 'none' };
    if (first === '') {
      const suffix = Number(last);
      if (!Number.isSafeInteger(suffix)) return { kind: 'none' };
      if (suffix === 0 || size === 0) continue;
      ranges.push({ start: Math.max(0, size - suffix), end: size - 1 });
      anySatisfiable = true;
      continue;
    }
    const start = Number(first);
    if (!Number.isSafeInteger(start)) return { kind: 'none' };
    const end = last === '' ? Number.MAX_SAFE_INTEGER : Number(last);
    if (!Number.isSafeInteger(end) || end < start) return { kind: 'none' };
    if (start >= size) continue;
    ranges.push({ start, end: Math.min(end, size - 1) });
    anySatisfiable = true;
  }
  if (!anySatisfiable) return { kind: 'unsatisfiable' };
  const total = ranges.reduce((a, r) => a + (r.end - r.start + 1), 0);
  if (ranges.length > 1 && total > size * 2) return { kind: 'none' };
  return { kind: 'ranges', ranges };
}

type Layout = {
  boundary: string;
  contentType: string;
  total: number;
  ranges: ByteRange[];
};

const partHead = (l: Layout, r: ByteRange, first: boolean) =>
  `${first ? '' : '\r\n'}--${l.boundary}\r\nContent-Type: ${l.contentType}\r\nContent-Range: bytes ${r.start}-${r.end}/${l.total}\r\n\r\n`;
const closing = (l: Layout) => `\r\n--${l.boundary}--\r\n`;

/** Exact body length, computed without reading any object data (Content-Length must be sent up front). */
export function multipartByterangesLength(l: Layout): number {
  let n = 0;
  l.ranges.forEach((r, i) => {
    n += Buffer.byteLength(partHead(l, r, i === 0)) + (r.end - r.start + 1);
  });
  return n + Buffer.byteLength(closing(l));
}

/** Streams a multipart/byteranges body; `open` supplies the bytes of each range. */
export async function* buildMultipartByteranges(
  l: Layout & { open: (r: ByteRange) => AsyncIterable<Buffer> },
): AsyncGenerator<Buffer> {
  for (let i = 0; i < l.ranges.length; i++) {
    const r = l.ranges[i];
    yield Buffer.from(partHead(l, r, i === 0), 'latin1');
    for await (const chunk of l.open(r)) yield chunk;
  }
  yield Buffer.from(closing(l), 'latin1');
}
