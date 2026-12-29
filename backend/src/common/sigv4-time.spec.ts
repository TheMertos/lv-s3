import {
  PRESIGN_MAX_SEC,
  checkHeaderDate,
  checkPresignDate,
  parseAmzDate,
} from './sigv4-time';

const T0 = Date.UTC(2026, 11, 29, 12, 0, 0);
const amz = (ms: number) =>
  new Date(ms).toISOString().replace(/[:-]|\.\d{3}/g, '');

describe('parseAmzDate', () => {
  it('parses a valid SigV4 timestamp and rejects garbage', () => {
    expect(parseAmzDate('20261229T120000Z')).toBe(T0);
    expect(parseAmzDate('2026-12-29T12:00:00Z')).toBeNull();
    expect(parseAmzDate('')).toBeNull();
    expect(parseAmzDate('20261329T120000Z')).toBeNull();
  });
});

describe('checkPresignDate (query authentication)', () => {
  const skew = 900;

  it('accepts a URL signed one hour ago that is valid for one day', () => {
    expect(
      checkPresignDate({
        now: T0,
        dateMs: T0 - 3600_000,
        expiresSec: 86400,
        maxSkewSec: skew,
        maxExpiresSec: PRESIGN_MAX_SEC,
      }),
    ).toEqual({ ok: true });
  });

  it('accepts a URL signed six days ago that is valid for seven', () => {
    expect(
      checkPresignDate({
        now: T0,
        dateMs: T0 - 6 * 86400_000,
        expiresSec: 604800,
        maxSkewSec: skew,
        maxExpiresSec: PRESIGN_MAX_SEC,
      }),
    ).toEqual({ ok: true });
  });

  it('refuses an expired URL with AccessDenied', () => {
    const r = checkPresignDate({
      now: T0,
      dateMs: T0 - 3601_000,
      expiresSec: 3600,
      maxSkewSec: skew,
      maxExpiresSec: PRESIGN_MAX_SEC,
    });
    expect(r).toMatchObject({ ok: false, status: 403, code: 'AccessDenied' });
  });

  it('accepts the exact last second of the lifetime', () => {
    expect(
      checkPresignDate({
        now: T0,
        dateMs: T0 - 3600_000,
        expiresSec: 3600,
        maxSkewSec: skew,
        maxExpiresSec: PRESIGN_MAX_SEC,
      }),
    ).toEqual({ ok: true });
  });

  it('refuses a URL dated more than the skew in the future', () => {
    const r = checkPresignDate({
      now: T0,
      dateMs: T0 + 3600_000,
      expiresSec: 300,
      maxSkewSec: skew,
      maxExpiresSec: PRESIGN_MAX_SEC,
    });
    expect(r).toMatchObject({
      ok: false,
      status: 403,
      code: 'RequestTimeTooSkewed',
    });
  });

  it('accepts a small forward skew', () => {
    expect(
      checkPresignDate({
        now: T0,
        dateMs: T0 + 60_000,
        expiresSec: 300,
        maxSkewSec: skew,
        maxExpiresSec: PRESIGN_MAX_SEC,
      }),
    ).toEqual({ ok: true });
  });

  it.each([691200, 0, -5, Number.NaN, 1.5])(
    'refuses X-Amz-Expires=%p with AuthorizationQueryParametersError',
    (expiresSec) => {
      const r = checkPresignDate({
        now: T0,
        dateMs: T0,
        expiresSec,
        maxSkewSec: skew,
        maxExpiresSec: PRESIGN_MAX_SEC,
      });
      expect(r).toMatchObject({
        ok: false,
        status: 400,
        code: 'AuthorizationQueryParametersError',
      });
    },
  );

  it('honours a lower configured maximum', () => {
    const r = checkPresignDate({
      now: T0,
      dateMs: T0,
      expiresSec: 7200,
      maxSkewSec: skew,
      maxExpiresSec: 3600,
    });
    expect(r).toMatchObject({
      ok: false,
      code: 'AuthorizationQueryParametersError',
    });
  });
});

describe('checkHeaderDate (header authentication keeps the symmetric window)', () => {
  it('accepts within the window in both directions', () => {
    expect(
      checkHeaderDate({ now: T0, dateMs: T0 - 800_000, maxSkewSec: 900 }),
    ).toEqual({ ok: true });
    expect(
      checkHeaderDate({ now: T0, dateMs: T0 + 800_000, maxSkewSec: 900 }),
    ).toEqual({ ok: true });
  });

  it('refuses a date 20 minutes in the past', () => {
    expect(
      checkHeaderDate({ now: T0, dateMs: T0 - 1200_000, maxSkewSec: 900 }),
    ).toMatchObject({
      ok: false,
      status: 403,
      code: 'RequestTimeTooSkewed',
    });
  });

  it('refuses a date 20 minutes in the future', () => {
    expect(
      checkHeaderDate({ now: T0, dateMs: T0 + 1200_000, maxSkewSec: 900 }),
    ).toMatchObject({
      ok: false,
      status: 403,
      code: 'RequestTimeTooSkewed',
    });
  });
});

describe('helpers', () => {
  it('amz() test helper formats like SigV4', () => {
    expect(amz(T0)).toBe('20261229T120000Z');
  });
});
