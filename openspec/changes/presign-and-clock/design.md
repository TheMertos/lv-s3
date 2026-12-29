# Design

## Context

Both `verify` (headers) and `verifyPresigned` call the same `Math.abs(now - requestMs) > maxSkewMs` check. For presigns the SigV4 rules say
the URL is valid from `X-Amz-Date` until `X-Amz-Date + X-Amz-Expires`; S3 itself refuses only URLs not yet valid (future dated beyond a 15 min skew).

## Goals / Non-Goals

**Goals:** correct validity window, S3 error codes, deterministic tests with a fake clock.
**Non-Goals:** revocation of individual presigned URLs (would need server state; rotate the service account instead), changing the max (stays 7 days).

## Decisions

### Split the check, keep the env var
`S3_SIGV4_MAX_SKEW_SEC` keeps its meaning for headers and for the future-date bound of presigns. Expiry is a separate, strictly additive rule.
*Alternative considered:* a second env `S3_PRESIGN_MAX_SKEW_SEC` - rejected, two knobs for the same clock tolerance invite misconfiguration.

### Order of checks
parse -> bounds of Expires -> future-date -> expired -> lookup secret -> signature. Date/expiry are cheap and do not leak key validity; the existing code
already did them before the secret lookup, so no new oracle appears. Tampering with `X-Amz-Date` or `X-Amz-Expires` yields `SignatureDoesNotMatch` because both are part of the signed query.

### Injectable clock
`Clock` token (`now(): number`) with a default `Date.now`; the middleware reads it. Tests substitute a fixed clock instead of faking `Date`.

## Risks / Trade-offs

- A leaked long-lived presigned URL works until expiry; this is AWS behaviour and is documented in SECURITY.md (use short expiries for sensitive objects).
