import {
  buildMultipartByteranges,
  multipartByterangesLength,
  parseRanges,
} from './multi-range';

describe('parseRanges (RFC 9110 14.1.2, S3 behaviour)', () => {
  const size = 1000;

  it('a single range behaves as before', () => {
    expect(parseRanges('bytes=0-9', size)).toEqual({
      kind: 'ranges',
      ranges: [{ start: 0, end: 9 }],
    });
    expect(parseRanges('bytes=990-', size)).toEqual({
      kind: 'ranges',
      ranges: [{ start: 990, end: 999 }],
    });
    expect(parseRanges('bytes=-10', size)).toEqual({
      kind: 'ranges',
      ranges: [{ start: 990, end: 999 }],
    });
  });

  it('several ranges keep the order the client asked for', () => {
    expect(parseRanges('bytes=500-509,0-9,100-109', size)).toEqual({
      kind: 'ranges',
      ranges: [
        { start: 500, end: 509 },
        { start: 0, end: 9 },
        { start: 100, end: 109 },
      ],
    });
  });

  it('clamps an end beyond the object and drops unsatisfiable parts of a set', () => {
    expect(parseRanges('bytes=0-9,5000-6000,990-5000', size)).toEqual({
      kind: 'ranges',
      ranges: [
        { start: 0, end: 9 },
        { start: 990, end: 999 },
      ],
    });
  });

  it('is unsatisfiable only when NO part is satisfiable', () => {
    expect(parseRanges('bytes=5000-6000,7000-8000', size)).toEqual({
      kind: 'unsatisfiable',
    });
    expect(parseRanges('bytes=-0', size)).toEqual({ kind: 'unsatisfiable' });
  });

  it('tolerates spaces around the list separators', () => {
    expect(parseRanges('bytes=0-9 , 20-29', size)).toEqual({
      kind: 'ranges',
      ranges: [
        { start: 0, end: 9 },
        { start: 20, end: 29 },
      ],
    });
  });

  it.each([
    '',
    'bytes=',
    'items=0-9',
    'bytes=a-b',
    'bytes=9-0',
    'bytes=0-9,x',
    'bytes=--5',
    'bytes=1-2-3',
  ])('ignores a malformed header %p (full 200 response, like S3)', (h) => {
    expect(parseRanges(h, size)).toEqual({ kind: 'none' });
  });

  it('ignores undefined', () => {
    expect(parseRanges(undefined, size)).toEqual({ kind: 'none' });
  });

  it('refuses to build a response for more than 100 ranges (denial of service guard): the header is ignored', () => {
    const many = Array.from(
      { length: 101 },
      (_, i) => `${i * 2}-${i * 2}`,
    ).join(',');
    expect(parseRanges(`bytes=${many}`, size)).toEqual({ kind: 'none' });
    const ok = Array.from({ length: 100 }, (_, i) => `${i * 2}-${i * 2}`).join(
      ',',
    );
    expect(parseRanges(`bytes=${ok}`, size).kind).toBe('ranges');
  });

  it('ranges that overlap more than they cover are served only up to the object size (no amplification)', () => {
    // 100 x the whole 1000-byte object would be 100 KB for a 1 KB object: refuse by ignoring the header
    const amp = Array.from({ length: 50 }, () => '0-999').join(',');
    expect(parseRanges(`bytes=${amp}`, size)).toEqual({ kind: 'none' });
  });
});

describe('multipart/byteranges body', () => {
  const data = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  const ranges = [
    { start: 2, end: 4 },
    { start: 10, end: 12 },
  ];

  async function collect(it: AsyncIterable<Buffer>): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const c of it) parts.push(c);
    return Buffer.concat(parts);
  }

  it('declares exactly the number of bytes it produces', async () => {
    const boundary = 'BOUNDARYtest123';
    const body = await collect(
      buildMultipartByteranges({
        boundary,
        contentType: 'text/plain',
        total: data.length,
        ranges,
        open: (r) =>
          (async function* () {
            yield data.subarray(r.start, r.end + 1);
          })(),
      }),
    );
    expect(body.length).toBe(
      multipartByterangesLength({
        boundary,
        contentType: 'text/plain',
        total: data.length,
        ranges,
      }),
    );
  });

  it('is a well-formed multipart/byteranges document', async () => {
    const boundary = 'B';
    const body = (
      await collect(
        buildMultipartByteranges({
          boundary,
          contentType: 'application/pdf',
          total: data.length,
          ranges,
          open: (r) =>
            (async function* () {
              yield data.subarray(r.start, r.end + 1);
            })(),
        }),
      )
    ).toString('latin1');
    expect(body).toBe(
      '--B\r\nContent-Type: application/pdf\r\nContent-Range: bytes 2-4/36\r\n\r\n234\r\n' +
        '--B\r\nContent-Type: application/pdf\r\nContent-Range: bytes 10-12/36\r\n\r\nabc\r\n' +
        '--B--\r\n',
    );
  });

  it('length is computable without reading any data (Content-Length must be known up front)', () => {
    expect(
      multipartByterangesLength({
        boundary: 'B',
        contentType: 'application/pdf',
        total: 36,
        ranges,
      }),
    ).toBe(
      Buffer.byteLength(
        '--B\r\nContent-Type: application/pdf\r\nContent-Range: bytes 2-4/36\r\n\r\n234\r\n' +
          '--B\r\nContent-Type: application/pdf\r\nContent-Range: bytes 10-12/36\r\n\r\nabc\r\n' +
          '--B--\r\n',
      ),
    );
  });
});
