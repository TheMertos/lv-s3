import { pageOpenUploads, type OpenUpload } from './multipart-listing';

const mk = (key: string, n: number): OpenUpload => ({
  key,
  uploadId: `u${n}`,
  initiated: new Date(1000 + n),
  seq: n,
});
const ALL = [
  mk('b/2', 4),
  mk('a', 1),
  mk('b/1', 3),
  mk('a', 2),
  mk('c', 5),
  mk('b/1', 6),
];

describe('pageOpenUploads', () => {
  it('sorts by key then initiation and returns everything under the limit', () => {
    const p = pageOpenUploads(ALL, { maxUploads: 1000 });
    expect(p.uploads.map((u) => `${u.key}:${u.uploadId}`)).toEqual([
      'a:u1',
      'a:u2',
      'b/1:u3',
      'b/1:u6',
      'b/2:u4',
      'c:u5',
    ]);
    expect(p.isTruncated).toBe(false);
    expect(p.nextKeyMarker).toBeUndefined();
  });

  it('filters by prefix', () => {
    const p = pageOpenUploads(ALL, { prefix: 'b/', maxUploads: 1000 });
    expect(p.uploads.map((u) => u.uploadId)).toEqual(['u3', 'u6', 'u4']);
  });

  it('pages with key and upload-id markers and never repeats or skips an upload', () => {
    const seen: string[] = [];
    let km: string | undefined;
    let um: string | undefined;
    let pages = 0;
    for (;;) {
      const p = pageOpenUploads(ALL, {
        maxUploads: 2,
        keyMarker: km,
        uploadIdMarker: um,
      });
      seen.push(...p.uploads.map((u) => u.uploadId));
      pages++;
      if (!p.isTruncated) break;
      expect(p.uploads.length).toBe(2);
      km = p.nextKeyMarker;
      um = p.nextUploadIdMarker;
    }
    expect(seen).toEqual(['u1', 'u2', 'u3', 'u6', 'u4', 'u5']);
    expect(pages).toBe(3);
  });

  it('key marker alone resumes after every upload of that key; an upload-id marker without key marker is ignored', () => {
    expect(
      pageOpenUploads(ALL, { maxUploads: 10, keyMarker: 'a' }).uploads.map(
        (u) => u.uploadId,
      ),
    ).toEqual(['u3', 'u6', 'u4', 'u5']);
    expect(
      pageOpenUploads(ALL, { maxUploads: 10, uploadIdMarker: 'u1' }).uploads,
    ).toHaveLength(6);
  });

  it('rolls keys up into common prefixes that count as one entry and resume past the whole prefix', () => {
    const p1 = pageOpenUploads(ALL, { delimiter: '/', maxUploads: 3 });
    expect(p1.uploads.map((u) => u.uploadId)).toEqual(['u1', 'u2']);
    expect(p1.commonPrefixes).toEqual(['b/']);
    expect(p1.isTruncated).toBe(true);
    const p2 = pageOpenUploads(ALL, {
      delimiter: '/',
      maxUploads: 3,
      keyMarker: p1.nextKeyMarker,
      uploadIdMarker: p1.nextUploadIdMarker,
    });
    expect(p2.uploads.map((u) => u.uploadId)).toEqual(['u5']);
    expect(p2.commonPrefixes).toEqual([]);
    expect(p2.isTruncated).toBe(false);
  });

  it('orders keys by UTF-8 bytes, not UTF-16 units', () => {
    const astral = '\u{1F600}'; // UTF-8 F0..., UTF-16 D83D...
    const bmp = '\uFF5E'; // UTF-8 EF BD 9E, UTF-16 FF5E
    const p = pageOpenUploads([mk(astral, 1), mk(bmp, 2)], {
      maxUploads: 10,
    });
    expect(p.uploads.map((u) => u.key)).toEqual([bmp, astral]);
  });
});
