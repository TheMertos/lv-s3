import {
  CopySourceError,
  evaluateCopyPreconditions,
  parseCopySource,
  parseCopySourceRange,
} from './copy-source';

describe('parseCopySource', () => {
  it.each([
    ['/bkt/key.txt', { bucket: 'bkt', key: 'key.txt' }],
    ['bkt/key.txt', { bucket: 'bkt', key: 'key.txt' }],
    ['/bkt/a/b/c.txt', { bucket: 'bkt', key: 'a/b/c.txt' }],
    ['/bkt/%C3%BCn%C3%AF%20c.txt', { bucket: 'bkt', key: 'ünï c.txt' }],
    ['/bkt/plus+sign.txt', { bucket: 'bkt', key: 'plus+sign.txt' }],
    ['/bkt/100%25.txt', { bucket: 'bkt', key: '100%.txt' }],
  ])('parses %p', (raw, want) => {
    expect(parseCopySource(raw)).toEqual(want);
  });

  it.each([
    ['', 'InvalidArgument'],
    ['/bkt', 'InvalidArgument'],
    ['/bkt/', 'InvalidArgument'],
    ['/', 'InvalidArgument'],
    ['/bkt/%zz', 'InvalidURI'],
    ['/bkt/a/../../other/x', 'InvalidArgument'],
    ['/bkt/.lv-s3/meta/x.json', 'InvalidArgument'],
  ])('refuses %p with %s', (raw, code) => {
    try {
      parseCopySource(raw);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(CopySourceError);
      expect((e as CopySourceError).code).toBe(code);
    }
  });

  it('refuses a versionId (no versioning) with NotImplemented', () => {
    try {
      parseCopySource('/bkt/key?versionId=abc');
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as CopySourceError).code).toBe('NotImplemented');
      expect((e as CopySourceError).status).toBe(501);
    }
  });

  it('a question mark that is part of the key must be percent-encoded and is kept', () => {
    expect(parseCopySource('/bkt/what%3Fis.txt')).toEqual({
      bucket: 'bkt',
      key: 'what?is.txt',
    });
  });
});

describe('parseCopySource with the separator percent-encoded', () => {
  it.each([
    ['bkt%2Fdir%2Ffile.txt', 'bkt', 'dir/file.txt'],
    ['/bkt%2fdir%2Ffile.txt', 'bkt', 'dir/file.txt'],
    ['bkt%2Fa%20b', 'bkt', 'a b'],
    ['bkt/dir%2Ffile', 'bkt', 'dir/file'],
  ])('%s', (raw, bucket, key) => {
    expect(parseCopySource(raw)).toEqual({ bucket, key });
  });

  it('an encoded dot-dot still cannot escape', () => {
    expect(() => parseCopySource('bkt%2F..%2F..%2Fother%2Fkey')).toThrow(
      CopySourceError,
    );
  });
});

describe('parseCopySourceRange', () => {
  it('parses bytes=a-b inside the object', () => {
    expect(parseCopySourceRange('bytes=0-9', 100)).toEqual({
      start: 0,
      end: 9,
    });
    expect(parseCopySourceRange('bytes=10-99', 100)).toEqual({
      start: 10,
      end: 99,
    });
  });

  it.each([
    'bytes=0-100',
    'bytes=50-10',
    'bytes=-5',
    'bytes=5-',
    'chars=0-5',
    'bytes=a-b',
    'bytes=0-9,20-29',
    '',
  ])(
    'refuses %p (S3 requires an explicit satisfiable first-last range)',
    (v) => {
      expect(() => parseCopySourceRange(v, 100)).toThrow(CopySourceError);
    },
  );

  it('an empty source cannot be range-copied', () => {
    expect(() => parseCopySourceRange('bytes=0-0', 0)).toThrow(CopySourceError);
  });
});

describe('evaluateCopyPreconditions', () => {
  const etag = 'abc123';
  const mtime = Date.UTC(2026, 11, 1) / 1000;
  it('passes with no conditions', () => {
    expect(evaluateCopyPreconditions({}, etag, mtime)).toBe('ok');
  });
  it('if-match: equal passes, different fails (quotes and W/ tolerated)', () => {
    expect(
      evaluateCopyPreconditions({ ifMatch: '"abc123"' }, etag, mtime),
    ).toBe('ok');
    expect(
      evaluateCopyPreconditions({ ifMatch: 'W/"abc123"' }, etag, mtime),
    ).toBe('ok');
    expect(evaluateCopyPreconditions({ ifMatch: '"zzz"' }, etag, mtime)).toBe(
      'precondition-failed',
    );
    expect(evaluateCopyPreconditions({ ifMatch: '*' }, etag, mtime)).toBe('ok');
  });
  it('if-none-match: equal fails with 412 (not 304: this is a copy, not a read)', () => {
    expect(
      evaluateCopyPreconditions({ ifNoneMatch: '"abc123"' }, etag, mtime),
    ).toBe('precondition-failed');
    expect(
      evaluateCopyPreconditions({ ifNoneMatch: '"other"' }, etag, mtime),
    ).toBe('ok');
  });
  it('if-unmodified-since: a source modified after the date fails', () => {
    expect(
      evaluateCopyPreconditions(
        { ifUnmodifiedSince: new Date((mtime - 10) * 1000).toUTCString() },
        etag,
        mtime,
      ),
    ).toBe('precondition-failed');
    expect(
      evaluateCopyPreconditions(
        { ifUnmodifiedSince: new Date((mtime + 10) * 1000).toUTCString() },
        etag,
        mtime,
      ),
    ).toBe('ok');
  });
  it('if-modified-since: a source NOT modified since the date fails', () => {
    expect(
      evaluateCopyPreconditions(
        { ifModifiedSince: new Date((mtime + 10) * 1000).toUTCString() },
        etag,
        mtime,
      ),
    ).toBe('precondition-failed');
    expect(
      evaluateCopyPreconditions(
        { ifModifiedSince: new Date((mtime - 10) * 1000).toUTCString() },
        etag,
        mtime,
      ),
    ).toBe('ok');
  });
});
