# Design

## Context

Production runs one replica behind Traefik with `TRUST_PROXY=1`. `resolveClientIp` returns the FIRST `X-Forwarded-For` entry, which Traefik
preserves from the client: a caller can send a forged `X-Forwarded-For` per request and get a fresh bucket each time. The Nest throttler uses Nest's default
tracker (`req.ip`), which already honours Express `trust proxy`, so the S3 limiter is probably fine, but the admin lockout uses `resolveClientIp`; the first task is a test that proves which paths are affected.
`streamToFile` unlinks its temp file on error but nothing maps errno to S3 errors. `main.ts` calls `enableShutdownHooks()` but never closes the HTTP server gracefully or fails readiness.

## Goals / Non-Goals

**Goals:** correct client IP, clean disk-full behaviour, no orphan accumulation, safe compression, key edge cases pinned by tests, graceful drain, minimal metrics.
**Non-Goals:** multi-replica locking, request signing offload, object-level deduplication, a full tracing stack, brotli quality tuning, HTTP/2 termination (Traefik does it).

## Decisions

### One client-IP function based on Express `trust proxy`
Use `req.ip` after `app.set('trust proxy', N)` (Express counts N hops from the right) in `resolveClientIp`, validated with `net.isIP`, instead of parsing the header by hand.
*Alternative considered:* take the first XFF entry - rejected, that is the spoofable behaviour being fixed.
`TRUST_PROXY=true` currently maps to 1; unchanged, documented.

### Errno mapping in one place
`mapStorageError(e)` in `common/storage-errors.ts` returns an S3 error (status, code, message, headers). Controller `catch` blocks and the multipart mapper call it, so Put/Part/Copy/Complete behave alike.
The disk-full test uses fault injection in the write stream plus one real `ENOSPC` test on `/dev/full` when available.

### Cleanup lives in a `MaintenanceModule` of the S3 app
A single-flight interval service (not cron) sharing code with lifecycle abort. Age is measured from the last part upload else the upload row. Files are matched by exact name patterns created by `uniqueSiblingTempPath`.
*Alternative considered:* reuse `LifecycleRunner` only - rejected: it needs a bucket rule, and the owner asked for unconditional orphan cleanup.

### Compression as a response transform with an allow-list
Implemented in the object response path (not a global `compression()` middleware), because the rules depend on object metadata (stored encoding, type, Range) known only in `serveObject`. zlib `createBrotliCompress`/`createGzip`
streams, level tuned for speed (gzip 6, br quality 4). The allow-list is a set of media types, not "everything except"; unknown types are not compressed.
*Alternative considered:* the `compression` npm package - rejected: its filter cannot see the stored type or that a range was served, and it adds a dependency to a security-sensitive path.

### Key handling relies on one decode
Express already decodes `req.path` once; the SigV4 canonical URI is built from the raw URL. Tests pin both; fixes go into `canonicalUriS3` and `resolveSafe` only where a test shows a defect.

### Graceful shutdown
`SIGTERM` handler: set `draining=true` (readiness 503), `server.close()`, `closeIdleConnections()`, wait for active requests or `SHUTDOWN_GRACE_MS`, `closeAllConnections()`, then `app.close()`.
Both ports. The manifest adds `terminationGracePeriodSeconds: 45` and `preStop: sleep 5`.

### Metrics by hand
A tiny counter registry (Map) rendered as Prometheus text, no new dependency. Labels are only method and status class (bounded cardinality).

## Risks / Trade-offs

- Strategy `Recreate` still has a gap between old pod stop and new pod ready; the drain only protects the running transfers (documented honestly in the release notes with the measured window).
- Compression raises CPU use for large text; bounded by min size 1 KiB and a max of 64 MiB per response (above that: identity).
- A `MIN_FREE_BYTES` readiness failure could take the pod out of service on a nearly full disk and stop reads too: the check is reported as degraded in the JSON but keeps HTTP 200 unless free space is below 16 MiB.
