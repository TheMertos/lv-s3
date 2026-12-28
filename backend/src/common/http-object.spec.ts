import {
  etagListMatches,
  evaluatePreconditions,
  ifRangeAllowsRange,
  parseRange,
} from './http-object';

describe('parseRange', () => {
  it('parses a-b, a- and -n', () => {
    expect(parseRange('bytes=0-4', 10)).toEqual({
      kind: 'range',
      range: { start: 0, end: 4 },
    });
    expect(parseRange('bytes=5-', 10)).toEqual({
      kind: 'range',
      range: { start: 5, end: 9 },
    });
    expect(parseRange('bytes=-3', 10)).toEqual({
      kind: 'range',
      range: { start: 7, end: 9 },
    });
  });
  it('clamps the end and an oversized suffix', () => {
    expect(parseRange('bytes=8-100', 10)).toEqual({
      kind: 'range',
      range: { start: 8, end: 9 },
    });
    expect(parseRange('bytes=-100', 10)).toEqual({
      kind: 'range',
      range: { start: 0, end: 9 },
    });
  });
  it('is unsatisfiable when the start is past the end, for -0 and for empty objects', () => {
    expect(parseRange('bytes=10-', 10).kind).toBe('unsatisfiable');
    expect(parseRange('bytes=10-20', 10).kind).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 10).kind).toBe('unsatisfiable');
    expect(parseRange('bytes=0-', 0).kind).toBe('unsatisfiable');
    expect(parseRange('bytes=-5', 0).kind).toBe('unsatisfiable');
  });
  it.each([
    undefined,
    '',
    'bytes=',
    'bytes=-',
    'bytes=a-b',
    'items=0-1',
    'bytes=5-2',
    'bytes=0-1,3-4',
    'bytes=0-99999999999999999999',
  ])('ignores %p', (v) => {
    expect(parseRange(v, 10).kind).toBe('none');
  });
});

describe('etagListMatches', () => {
  it('compares opaque tags, lists, weak tags and *', () => {
    expect(etagListMatches('"abc"', 'abc')).toBe(true);
    expect(etagListMatches('W/"abc"', 'abc')).toBe(true);
    expect(etagListMatches('"x", "abc"', 'abc')).toBe(true);
    expect(etagListMatches('*', 'abc')).toBe(true);
    expect(etagListMatches('"x"', 'abc')).toBe(false);
    expect(etagListMatches('""', 'abc')).toBe(false);
  });
});

describe('evaluatePreconditions', () => {
  const t = Date.UTC(2026, 11, 1) / 1000;
  const http = (s: number) => new Date(s * 1000).toUTCString();
  it('If-Match wins over If-Unmodified-Since', () => {
    expect(evaluatePreconditions({ ifMatch: '"x"' }, 'abc', t)).toBe(
      'precondition-failed',
    );
    expect(
      evaluatePreconditions(
        { ifMatch: '"abc"', ifUnmodifiedSince: http(t - 100) },
        'abc',
        t,
      ),
    ).toBe('proceed');
  });
  it('If-Unmodified-Since fails when modified later', () => {
    expect(
      evaluatePreconditions({ ifUnmodifiedSince: http(t - 1) }, 'abc', t),
    ).toBe('precondition-failed');
    expect(
      evaluatePreconditions({ ifUnmodifiedSince: http(t) }, 'abc', t),
    ).toBe('proceed');
  });
  it('If-None-Match gives 304 and wins over If-Modified-Since', () => {
    expect(evaluatePreconditions({ ifNoneMatch: '"abc"' }, 'abc', t)).toBe(
      'not-modified',
    );
    expect(
      evaluatePreconditions(
        { ifNoneMatch: '"other"', ifModifiedSince: http(t) },
        'abc',
        t,
      ),
    ).toBe('proceed');
  });
  it('If-Modified-Since gives 304 when not newer; invalid dates are ignored', () => {
    expect(evaluatePreconditions({ ifModifiedSince: http(t) }, 'abc', t)).toBe(
      'not-modified',
    );
    expect(
      evaluatePreconditions({ ifModifiedSince: http(t - 10) }, 'abc', t),
    ).toBe('proceed');
    expect(
      evaluatePreconditions({ ifModifiedSince: 'garbage' }, 'abc', t),
    ).toBe('proceed');
  });
});

describe('ifRangeAllowsRange', () => {
  const t = 1700000000;
  it('accepts no If-Range, a strong match, an equal date', () => {
    expect(ifRangeAllowsRange(undefined, 'abc', t)).toBe(true);
    expect(ifRangeAllowsRange('"abc"', 'abc', t)).toBe(true);
    expect(ifRangeAllowsRange(new Date(t * 1000).toUTCString(), 'abc', t)).toBe(
      true,
    );
  });
  it('rejects mismatches and weak tags', () => {
    expect(ifRangeAllowsRange('"x"', 'abc', t)).toBe(false);
    expect(ifRangeAllowsRange('W/"abc"', 'abc', t)).toBe(false);
    expect(
      ifRangeAllowsRange(new Date((t - 5) * 1000).toUTCString(), 'abc', t),
    ).toBe(false);
    expect(ifRangeAllowsRange('garbage', 'abc', t)).toBe(false);
  });
});
