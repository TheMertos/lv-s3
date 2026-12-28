import {
  chooseStoredContentType,
  contentTypeFromBytes,
  contentTypeFromKey,
  dispositionWithFilename,
  isActiveContentType,
  isGenericContentType,
  isInlineSafeContentType,
  normalizeCacheControl,
  normalizeContentDisposition,
  normalizeContentType,
  withDefaultCharset,
} from './content-type';

describe('normalizeContentType', () => {
  it('accepts and lower-cases valid media types with parameters', () => {
    expect(normalizeContentType('Application/PDF')).toBe('application/pdf');
    expect(normalizeContentType('text/html; charset=UTF-8')).toBe(
      'text/html; charset=utf-8',
    );
    expect(normalizeContentType('multipart/form-data; boundary="a b"')).toBe(
      'multipart/form-data; boundary="a b"',
    );
  });
  it.each([
    undefined,
    '',
    'bogus',
    'text/html, text/plain',
    'text/html\r\nX: 1',
    'text/\u00e9',
    '<script>/x',
    'a/b;;;',
    `text/${'a'.repeat(600)}`,
  ])('rejects %p', (v) => {
    expect(normalizeContentType(v as string)).toBeUndefined();
  });
});

describe('generic types and fallbacks', () => {
  it('treats octet-stream and form-urlencoded as generic', () => {
    expect(isGenericContentType('application/octet-stream')).toBe(true);
    expect(isGenericContentType('application/x-www-form-urlencoded')).toBe(
      true,
    );
    expect(isGenericContentType('binary/octet-stream')).toBe(true);
    expect(isGenericContentType(undefined)).toBe(true);
    expect(isGenericContentType('application/pdf')).toBe(false);
  });
  it('derives from the key extension, case-insensitively, last extension wins', () => {
    expect(contentTypeFromKey('a/b/Deck.PDF')).toBe('application/pdf');
    expect(contentTypeFromKey('x/archive.tar.gz')).toBe('application/gzip');
    expect(contentTypeFromKey('x/.hidden')).toBeUndefined();
    expect(contentTypeFromKey('x/noext')).toBeUndefined();
    expect(contentTypeFromKey('x/trailing.')).toBeUndefined();
  });
  it('detects magic bytes', () => {
    expect(contentTypeFromBytes(Buffer.from('%PDF-1.7 ...'))).toBe(
      'application/pdf',
    );
    expect(
      contentTypeFromBytes(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe('image/png');
    expect(
      contentTypeFromBytes(Buffer.from([0, 1, 2, 0, 9, 9])),
    ).toBeUndefined();
    expect(contentTypeFromBytes(Buffer.alloc(0))).toBeUndefined();
  });
  it('chooseStoredContentType: specific client type beats extension beats magic', () => {
    expect(chooseStoredContentType('image/png', 'a.pdf')).toBe('image/png');
    expect(chooseStoredContentType('application/octet-stream', 'a.pdf')).toBe(
      'application/pdf',
    );
    expect(
      chooseStoredContentType(undefined, 'noext', Buffer.from('%PDF-1.4')),
    ).toBe('application/pdf');
    expect(chooseStoredContentType('garbage', 'noext')).toBeUndefined();
  });
});

describe('active content rule', () => {
  it.each([
    'text/html',
    'text/html; charset=utf-8',
    'application/xhtml+xml',
    'image/svg+xml',
    'application/xml',
    'text/xml',
    'application/atom+xml',
    'text/javascript',
    'application/javascript',
    'text/css',
    'application/wasm',
  ])('%s is active', (t) => {
    expect(isActiveContentType(t)).toBe(true);
    expect(isInlineSafeContentType(t)).toBe(false);
  });
  it.each([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'video/mp4',
    'audio/mpeg',
    'text/plain',
    'application/json',
  ])('%s is inline-safe', (t) => {
    expect(isActiveContentType(t)).toBe(false);
    expect(isInlineSafeContentType(t)).toBe(true);
  });
  it('application/zip is neither active nor forced inline', () => {
    expect(isActiveContentType('application/zip')).toBe(false);
    expect(isInlineSafeContentType('application/zip')).toBe(false);
  });
});

describe('header helpers', () => {
  it('adds charset to textual types only', () => {
    expect(withDefaultCharset('text/plain')).toBe('text/plain; charset=utf-8');
    expect(withDefaultCharset('text/plain; charset=latin1')).toBe(
      'text/plain; charset=latin1',
    );
    expect(withDefaultCharset('application/pdf')).toBe('application/pdf');
  });
  it('accepts only inline/attachment dispositions without control characters', () => {
    expect(normalizeContentDisposition('attachment; filename="a.pdf"')).toBe(
      'attachment; filename="a.pdf"',
    );
    expect(normalizeContentDisposition('inline')).toBe('inline');
    expect(normalizeContentDisposition('form-data; name=x')).toBeUndefined();
    expect(normalizeContentDisposition('inline\r\nX-Evil: 1')).toBeUndefined();
    expect(
      normalizeContentDisposition('inline; filename="\u00e4.pdf"'),
    ).toBeUndefined();
  });
  it('validates Cache-Control', () => {
    expect(normalizeCacheControl('public, max-age=60')).toBe(
      'public, max-age=60',
    );
    expect(normalizeCacheControl('a\nb')).toBeUndefined();
  });
  it('builds an ASCII fallback and an RFC 5987 name', () => {
    expect(dispositionWithFilename('inline', 'x/Grüße "q".pdf')).toBe(
      `inline; filename="Gr__e _q_.pdf"; filename*=UTF-8''Gr%C3%BC%C3%9Fe%20%22q%22.pdf`,
    );
  });
});
