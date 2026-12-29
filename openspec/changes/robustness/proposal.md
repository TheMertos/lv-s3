# Proposal

## Why

Behind Traefik the admin lockout keys on the wrong address (`resolveClientIp` takes the first `X-Forwarded-For` entry, which a client can forge, so a limit is bypassable).
A full disk leaves temp files or answers with a raw 500. Aborted multipart uploads and their part files accumulate (cleanup only runs through lifecycle rules, which are opt-in).
Responses are never compressed. Odd keys (double encoding, unicode normalisation) are untested. Single PUTs are limited to 100 MiB and there is no documented path for larger objects.
The process stops on SIGTERM without waiting for in-flight transfers, so every rollout cuts downloads. There is no metrics endpoint and the S3 port has no structured access log.

## What Changes

- `TRUST_PROXY=<hops>`: client IP = the entry `hops` from the right of `X-Forwarded-For` (not the first one), used by the S3 throttler and admin lockout; spoofed leading entries are ignored; when the setting is off the socket address is used.
- ENOSPC/EDQUOT/EIO during upload -> S3 error `ServiceUnavailable` 503 + `Retry-After` for ENOSPC and `InternalError` 500 for other I/O errors, temp files removed, partial file never visible; `/health/ready` reports low free space.
- Orphan cleanup job: multipart uploads without activity for `MULTIPART_ABORT_AFTER_HOURS` (default 168) are aborted with their part files; stray `.lv-s3-*.tmp` files older than 1 h and `.lv-s3/multipart/<id>` directories without a DB row are removed.
- Response compression (gzip, br) for compressible types only, only for GET without Range, not when already encoded, not below 1 KiB, never for pdf/zip/video/audio/raster images, with `Vary: Accept-Encoding` and a weak-ETag rule.
- Key handling: double URL-encoded paths, `+` vs `%20`, unicode (NFC/NFD kept distinct, as S3), `..` and `//` keys, keys up to 1024 bytes, reserved names - tested and fixed where wrong.
- Large objects: documented multipart path; single PUT limit stays configurable (default raised to 5 GiB, streamed to disk anyway); multipart bounds (10000 parts) verified.
- Graceful shutdown: on SIGTERM readiness fails immediately, new connections stop, in-flight requests finish up to `SHUTDOWN_GRACE_MS` (default 25 s), then sockets close.
- Observability: `/health` and `/health/ready` on the S3 port too, Prometheus text metrics (`/metrics` on the admin port, token-protected or loopback only), structured access log for S3 requests without query secrets.
- Security headers on S3 error and list responses (`X-Content-Type-Options`, `Cache-Control: no-store`).

## Capabilities

### New Capabilities
- `client-ip-resolution`: how the rate limiter and lockout obtain the client address behind proxies.
- `disk-full-handling`: behaviour and cleanup when the storage volume cannot take a write.
- `orphan-cleanup`: removal of abandoned multipart uploads and stray temp files.
- `response-compression`: when and how responses are compressed.
- `key-encoding`: handling of URL-encoded, unicode and unusual object keys.
- `graceful-shutdown`: shutdown sequence that protects in-flight transfers.
- `observability`: health, metrics and log hygiene of the S3 port.

### Modified Capabilities

## Impact

- `common/client-ip.ts`, `main.ts` (shutdown, trust proxy), `s3-app.module.ts` (compression, metrics), `storage.service.ts`/`stream-to-file.ts` (errno mapping), new `modules/maintenance` (cleanup job), `health.service.ts`, deploy manifest (`terminationGracePeriodSeconds`, env), README.
- New runtime dependency: none (`zlib` has gzip and brotli; metrics are rendered by hand).
