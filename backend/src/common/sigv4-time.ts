/**
 * Time rules of AWS Signature V4, kept free of I/O so they can be tested with a fixed clock.
 *
 * - Header authentication (`Authorization` + `x-amz-date`): the request time must be within
 *   `maxSkewSec` of the server clock in BOTH directions.
 * - Query authentication (presigned URL): the URL is valid from `X-Amz-Date` until
 *   `X-Amz-Date + X-Amz-Expires`. Only a date in the FUTURE beyond `maxSkewSec` is refused as skewed;
 *   a date in the past is fine as long as the URL has not expired.
 */

/** Largest lifetime AWS allows for a presigned URL (7 days). */
export const PRESIGN_MAX_SEC = 604800;

export type TimeCheck =
  | { ok: true }
  | { ok: false; status: number; code: string; message: string };

/** Parses `YYYYMMDDTHHMMSSZ` to UTC milliseconds, or null when it is not a valid SigV4 timestamp. */
export function parseAmzDate(amzDate: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map((v) => parseInt(v, 10));
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(ms);
  if (
    Number.isNaN(ms) ||
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d ||
    back.getUTCHours() !== h ||
    back.getUTCMinutes() !== mi ||
    back.getUTCSeconds() !== s
  ) {
    return null;
  }
  return ms;
}

const SKEWED: TimeCheck = {
  ok: false,
  status: 403,
  code: 'RequestTimeTooSkewed',
  message:
    'The difference between the request time and the server time is too large',
};

/** Symmetric clock-skew check for header-signed requests. */
export function checkHeaderDate(p: {
  now: number;
  dateMs: number;
  maxSkewSec: number;
}): TimeCheck {
  return Math.abs(p.now - p.dateMs) > p.maxSkewSec * 1000
    ? SKEWED
    : { ok: true };
}

/** Validity window of a presigned URL. */
export function checkPresignDate(p: {
  now: number;
  dateMs: number;
  expiresSec: number;
  maxSkewSec: number;
  maxExpiresSec: number;
}): TimeCheck {
  const limit = Math.min(p.maxExpiresSec, PRESIGN_MAX_SEC);
  if (
    !Number.isInteger(p.expiresSec) ||
    p.expiresSec < 1 ||
    p.expiresSec > limit
  ) {
    return {
      ok: false,
      status: 400,
      code: 'AuthorizationQueryParametersError',
      message: `X-Amz-Expires must be an integer between 1 and ${limit} seconds`,
    };
  }
  if (p.dateMs - p.now > p.maxSkewSec * 1000) return SKEWED;
  if (p.now > p.dateMs + p.expiresSec * 1000) {
    return {
      ok: false,
      status: 403,
      code: 'AccessDenied',
      message: 'Request has expired',
    };
  }
  return { ok: true };
}
