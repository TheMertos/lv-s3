# Proposal

## Why

`verifyPresigned` applies the header-request skew window (`S3_SIGV4_MAX_SKEW_SEC`, 900 s) to the presigned `X-Amz-Date`. A URL signed
with `X-Amz-Expires=86400` therefore dies after 15 minutes with `RequestTimeTooSkewed`, although its expiry is still ahead. AWS allows
presigned URLs for up to 7 days; the server's own `S3_PRESIGN_MAX_EXPIRES_SEC` (default 604800) is then never reachable. Share links, signed
downloads in e-mails and browser uploads are all affected.

## What Changes

- Presigned (query-auth) requests: reject only when `X-Amz-Date` lies in the FUTURE beyond the skew window, or when `now > date + X-Amz-Expires`.
  A past date with an unexpired `X-Amz-Expires` is valid.
- Header-signed requests keep the symmetric skew window (past and future).
- `X-Amz-Expires` outside `1..S3_PRESIGN_MAX_EXPIRES_SEC` (max 604800) is refused with `AuthorizationQueryParametersError`.
- Error codes match S3: expired -> `AccessDenied` ("Request has expired"), future-dated -> `RequestTimeTooSkewed`.
- The clock source becomes injectable for tests.

## Capabilities

### New Capabilities
- `presigned-url-expiry`: validity window of presigned URLs and the separate clock-skew rule of header-signed requests.

### Modified Capabilities

## Impact

- `sigv4.middleware.ts` (`verifyPresigned`, `verify`), a small `common/clock.ts`, tests in `sigv4.middleware.spec.ts` and e2e.
- No data or config change; existing env names keep their meaning (`S3_SIGV4_MAX_SKEW_SEC` applies to header auth and to future-dated presigns).
