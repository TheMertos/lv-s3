import {
  MAX_USER_METADATA_BYTES,
  MetadataError,
  normalizeContentEncoding,
  normalizeContentLanguage,
  normalizeExpires,
  parseUserMetadata,
  userMetadataHeaders,
} from './object-metadata';

describe('parseUserMetadata (x-amz-meta-*)', () => {
  it('collects x-amz-meta-* headers with lower-cased names', () => {
    expect(
      parseUserMetadata({
        'x-amz-meta-owner': 'mert',
        'x-amz-meta-ticket': '42',
        'content-type': 'text/plain',
      }),
    ).toEqual({ owner: 'mert', ticket: '42' });
  });

  it('returns an empty object when there is none', () => {
    expect(parseUserMetadata({})).toEqual({});
  });

  it('accepts the S3 limit of 2048 bytes in total and refuses one byte more', () => {
    const name = 'k';
    const fit = 'v'.repeat(MAX_USER_METADATA_BYTES - name.length);
    expect(
      Object.keys(parseUserMetadata({ [`x-amz-meta-${name}`]: fit })),
    ).toEqual([name]);
    expect(() =>
      parseUserMetadata({ [`x-amz-meta-${name}`]: fit + 'v' }),
    ).toThrow(MetadataError);
    try {
      parseUserMetadata({ [`x-amz-meta-${name}`]: fit + 'v' });
    } catch (e) {
      expect((e as MetadataError).code).toBe('MetadataTooLarge');
    }
  });

  it('counts all headers together', () => {
    const half = 'a'.repeat(1100);
    expect(() =>
      parseUserMetadata({ 'x-amz-meta-a': half, 'x-amz-meta-b': half }),
    ).toThrow(MetadataError);
  });

  it.each([
    ['control characters', 'a\r\nInjected: yes'],
    ['a tab', 'a\tb'],
    ['non-ASCII text', 'grüß'],
    ['a NUL', 'a\u0000b'],
  ])('drops a value with %s instead of echoing it', (_n, value) => {
    expect(
      parseUserMetadata({ 'x-amz-meta-bad': value, 'x-amz-meta-ok': 'fine' }),
    ).toEqual({ ok: 'fine' });
  });

  it.each([
    'x-amz-meta-',
    'x-amz-meta-has space',
    'x-amz-meta-a/b',
    'x-amz-meta-ä',
  ])('drops the header name %p', (name) => {
    expect(parseUserMetadata({ [name]: 'v' })).toEqual({});
  });

  it('ignores array-valued duplicates it cannot represent safely by joining them with a comma', () => {
    expect(parseUserMetadata({ 'x-amz-meta-dup': ['a', 'b'] })).toEqual({
      dup: 'a,b',
    });
  });

  it('never lets a name pollute Object.prototype', () => {
    const out = parseUserMetadata({
      'x-amz-meta-__proto__': 'x',
      'x-amz-meta-constructor': 'y',
    });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(null);
    expect(out['constructor']).toBe('y');
  });
});

describe('userMetadataHeaders', () => {
  it('renders stored metadata as response headers', () => {
    expect(userMetadataHeaders({ owner: 'mert', ticket: '42' })).toEqual({
      'x-amz-meta-owner': 'mert',
      'x-amz-meta-ticket': '42',
    });
  });

  it('re-validates stored values (a hand-edited sidecar cannot inject a header)', () => {
    expect(userMetadataHeaders({ ok: 'v', bad: 'a\r\nX: y' })).toEqual({
      'x-amz-meta-ok': 'v',
    });
  });
});

describe('Content-Encoding / Content-Language / Expires', () => {
  it('keeps gzip and strips aws-chunked from Content-Encoding', () => {
    expect(normalizeContentEncoding('gzip')).toBe('gzip');
    expect(normalizeContentEncoding('aws-chunked, gzip')).toBe('gzip');
    expect(normalizeContentEncoding('aws-chunked')).toBeUndefined();
    expect(normalizeContentEncoding('br')).toBe('br');
    expect(normalizeContentEncoding('gzip, br')).toBe('gzip, br');
  });

  it.each(['', 'gz ip', 'gzip;q=1', 'a\r\nb', 'x'.repeat(200), 'ünï'])(
    'drops Content-Encoding %p',
    (v) => {
      expect(normalizeContentEncoding(v)).toBeUndefined();
    },
  );

  it('accepts language tags', () => {
    expect(normalizeContentLanguage('de')).toBe('de');
    expect(normalizeContentLanguage('en-US, de-DE')).toBe('en-US, de-DE');
  });

  it.each(['', 'de\r\nX: 1', 'ünï', 'x'.repeat(300), '<script>'])(
    'drops Content-Language %p',
    (v) => {
      expect(normalizeContentLanguage(v)).toBeUndefined();
    },
  );

  it('accepts an HTTP date and re-formats it, drops an invalid one', () => {
    expect(normalizeExpires('Wed, 21 Oct 2026 07:28:00 GMT')).toBe(
      'Wed, 21 Oct 2026 07:28:00 GMT',
    );
    expect(normalizeExpires('not a date')).toBeUndefined();
    expect(normalizeExpires('')).toBeUndefined();
    expect(normalizeExpires('a\r\nb')).toBeUndefined();
  });
});
