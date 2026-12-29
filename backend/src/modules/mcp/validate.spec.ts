import {
  InputError,
  validateBucket,
  validateKey,
  validatePrefix,
  safeText,
  escapeForDisplay,
} from './validate';

describe('validateBucket', () => {
  it.each(['my-bucket', 'a1b', 'corenty-public', 'logs.2026', 'a'.repeat(63)])(
    'accepts %s',
    (n) => expect(validateBucket(n)).toBe(n),
  );

  it.each([
    ['empty', ''],
    ['too short', 'ab'],
    ['too long', 'a'.repeat(64)],
    ['uppercase', 'MyBucket'],
    ['leading dot', '.abc'],
    ['trailing dash', 'abc-'],
    ['double dot', 'a..b'],
    ['dot dash', 'a.-b'],
    ['dash dot', 'a-.b'],
    ['IP address', '192.168.1.1'],
    ['traversal', '../data'],
    ['slash', 'a/b'],
    ['backslash', 'a\\b'],
    ['NUL', 'ab\u0000c'],
    ['newline', 'ab\nc'],
    ['space', 'a b'],
    ['percent', 'a%2eb'],
    ['unicode letter', 'bücket'],
    ['RTL override', 'ab\u202Ec'],
    ['zero width', 'ab\u200Bc'],
    ['fullwidth look-alike', 'ａｂｃ'],
    ['reserved name', '.lv-s3'],
    ['not a string', 123 as unknown as string],
  ])('rejects %s', (_n, v) => {
    expect(() => validateBucket(v)).toThrow(InputError);
  });
});

describe('validateKey', () => {
  it.each([
    'a.txt',
    'dir/sub/file.pdf',
    'ünï/çode.txt',
    'with space.txt',
    'a+b=c&d.txt',
    'x'.repeat(1024),
    'folder/',
  ])('accepts %s', (k) => expect(validateKey(k)).toBe(k));

  it.each([
    ['empty', ''],
    ['leading slash', '/abs'],
    ['dot segment', 'a/./b'],
    ['dot dot', 'a/../b'],
    ['leading dot dot', '../x'],
    ['only dot dot', '..'],
    ['empty segment', 'a//b'],
    ['backslash', 'a\\b'],
    ['NUL', 'a\u0000b'],
    ['newline', 'a\nb'],
    ['carriage return', 'a\rb'],
    ['tab', 'a\tb'],
    ['ESC (terminal escape)', 'a\u001b[31mred'],
    ['DEL', 'a\u007fb'],
    ['C1 control', 'a\u0085b'],
    ['RTL override', 'a\u202Eb'],
    ['LTR isolate', 'a\u2066b'],
    ['line separator', 'a\u2028b'],
    ['BOM', '\uFEFFa'],
    ['lone surrogate', 'a\uD800b'],
    ['too long (1025 bytes)', 'x'.repeat(1025)],
    ['too long in bytes (multi-byte)', 'ü'.repeat(513)],
    ['reserved meta file', '.lv-s3-bucket.json'],
    ['reserved folder', '.lv-s3/multipart/x'],
    [
      'reserved temp name',
      '.a.lv-s3-copy-0123456789abcdef0123456789abcdef.tmp',
    ],
    ['not a string', {} as unknown as string],
  ])('rejects %s', (_n, v) => {
    expect(() => validateKey(v)).toThrow(InputError);
  });

  it('error messages never echo the offending value', () => {
    try {
      validateKey('secret-looking/../../etc/passwd');
      throw new Error('should throw');
    } catch (e) {
      expect((e as Error).message).not.toContain('passwd');
      expect((e as InputError).code).toBe('invalid_input');
    }
  });
});

describe('validatePrefix', () => {
  it('accepts empty and folder-like prefixes', () => {
    expect(validatePrefix('')).toBe('');
    expect(validatePrefix('logs/')).toBe('logs/');
    expect(validatePrefix('logs/2026')).toBe('logs/2026');
  });
  it.each([
    '/x',
    '../x',
    'a/../b',
    'a\u0000',
    'a\nb',
    'a\u202Eb',
    'x'.repeat(1025),
  ])('rejects %j', (p) => expect(() => validatePrefix(p)).toThrow(InputError));
});

describe('safeText (labels and free text)', () => {
  it('accepts printable text including newlines when asked', () => {
    expect(safeText('hello world', { max: 50 })).toBe('hello world');
    expect(safeText('a\nb', { max: 50, multiline: true })).toBe('a\nb');
  });
  it('rejects control characters, bidi marks and overlong text', () => {
    expect(() => safeText('a\nb', { max: 50 })).toThrow(InputError);
    expect(() => safeText('a\u001bb', { max: 50, multiline: true })).toThrow(
      InputError,
    );
    expect(() => safeText('a\u202Eb', { max: 50 })).toThrow(InputError);
    expect(() => safeText('x'.repeat(51), { max: 50 })).toThrow(InputError);
  });
});

describe('escapeForDisplay', () => {
  it('escapes control characters so a key can never forge a line or a terminal sequence', () => {
    expect(escapeForDisplay('a\nb')).toBe('a\\u000ab');
    expect(escapeForDisplay('\u001b[31m')).toBe('\\u001b[31m');
    expect(escapeForDisplay('a\u202Eb')).toBe('a\\u202eb');
    expect(escapeForDisplay('plain')).toBe('plain');
  });
  it('is idempotent-safe for backslashes (no ambiguity with real escapes)', () => {
    expect(escapeForDisplay('a\\u000ab')).toBe('a\\\\u000ab');
  });
  it('truncates very long values with an explicit marker', () => {
    const out = escapeForDisplay('x'.repeat(5000), 100);
    expect(out.length).toBeLessThanOrEqual(110);
    expect(out.endsWith('…[truncated]')).toBe(true);
  });
});
