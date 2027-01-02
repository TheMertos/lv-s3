# Changelog

## 0.5.0

Why a minor version: one new S3 operation and a server-side fix, no breaking change. **No database migration, no change of the stored object, sidecar or sealed format**: a 0.4.0 (or 0.3.0) image still runs on data written by 0.5.0, rolling back is `kubectl set image` and needs no data step (no rollback rehearsal script run was needed because no format is touched).

Re-checked against the operations the CNCF Distribution registry (`registry:3`, S3 driver) and SDK object stores need: CopyObject, UploadPartCopy, DeleteObjects, Range, ETag and the multipart calls were already complete since 0.2.0 / 0.3.0 (a spike that saw them failing had used the old 0.1.5 image). What was really missing in 0.4.0 is below.

### Added
- **ListMultipartUploads** (`GET /bucket?uploads`): `prefix`, `delimiter` (CommonPrefixes), `key-marker`, `upload-id-marker`, `max-uploads`, `IsTruncated`, `NextKeyMarker`, `NextUploadIdMarker`; ordered by key (UTF-8 bytes) then initiation time; needs list permission on the bucket (a service account scoped to other buckets gets 403). It was `501 NotImplemented`.
- `x-amz-copy-source` with the separator percent-encoded (`bucket%2Fkey`), as AWS accepts; the scope check sees the decoded source.
- `docs/s3-api-coverage.md`: every supported and every unsupported operation.
- `scripts/interop/`: aws-sdk-go-v2 and minio-go tests, a CNCF Distribution `registry:3` push / pull / garbage-collect run on lv-s3, and a 1 GiB streaming check with server memory.

### Fixed
- **Parallel uploads crashed with HTTP 500** (`SQLITE_ERROR: cannot start a transaction within a transaction` and `Transaction is not started yet`). Root cause: `repository.save()` opens its own transaction on the connection's single SQLite query runner without going through the one-at-a-time queue that only `EntityManager.transaction` used, so two starters could both issue `BEGIN`, or one could commit the transaction the other had opened. `save()` / `remove()` now take the same turn. Sixteen parallel multipart uploads (48 parts) complete without a retry.

### Notes
- Keys with an empty path segment (`a//b`), `.` or `..` stay refused by design.
- Tests: 28 e2e tests with the AWS SDK for JS v3 over real HTTP (`backend/test/registry-ops.e2e-spec.ts`), 13 guard mutants, all killed (`openspec/changes/registry-s3-operations/release/`).

## 0.4.0

Why a minor version: additive. A new, optional MCP server (stdio and Tailscale-only Streamable HTTP) lets an AI agent operate lv-s3. Nothing changes for S3 clients or the admin console unless you enable it. **One additive database migration** (`mcp_approvals`, `mcp_secret_claims`: new tables only, nothing existing is altered), so a 0.3.0 or 0.2.0 image still runs on the migrated database. See `docs/mcp.md` and the threat model in `SECURITY.md`.

### Added
- **MCP server with 36 tools**: 12 read, 8 single-step writes (always private buckets, bounded puts, presign), 16 in eight `_prepare` / `_execute` pairs for everything destructive or exposure-changing (delete bucket, delete objects or a prefix, public read on, inline active content on, create / delete / change the scope of / rotate a service account). A `_prepare` call changes nothing and returns a single-use approval id (5 minutes, bound to the token and the exact payload, stored hashed, consumed atomically) plus a summary a human must read.
- **Transports**: `node dist/mcp-stdio.js`, and a Streamable HTTP listener on its own port (`MCP_HTTP_PORT`, off by default) with Bearer tokens of class read, write or admin (constant-time compare, at least 32 characters, token file with live reload and revocation, per-address lockout, Host and Origin allow-lists, body and batch limits, no sessions). The process refuses to start an HTTP listener without a token. There is no public route: the deploy overlay adds a ClusterIP Service only.
- **Service-account secrets never travel through MCP**: create and rotate return an access key id and a one-time claim; a human redeems it once with `POST /service-accounts/claims/{id}/redeem` on the admin API.
- Audit rows for every call and approval event (actor `mcp`, token id, never a token or arguments), `lvs3_mcp_*` metrics.
- `deploy/k8s/corenty-mcp/` (opt-in overlay: ClusterIP Service, token Secret mount, NetworkPolicy proposal), `scripts/security/` (guard mutation harness, manifest check, SBOM and licence summary), `scripts/dev/mcp-*-smoke.*`.

### Security
- Pod hardening in `deployment.yaml`: RuntimeDefault seccomp, no privilege escalation, all capabilities dropped except the five the root entrypoint needs, no service-account token, CPU limit. `runAsNonRoot` stays unset (documented exception: the entrypoint chowns the data volume first).
- `npm audit fix` on both lockfiles: frontend 0 vulnerabilities, backend high or critical 18 down to 11 (rest documented with a review date in `SECURITY.md`).
- Testing of the MCP layer (fuzzing, auth bypass, traversal, SSRF, replay and forgery, race, exhaustion, prompt-injection drill, guard mutation checks) was done by the project itself; it is not independent, audited, penetration-tested or certified.

### Rolling back
Roll back with `kubectl set image` to the previous digest. The two new tables stay in the database and are ignored by older versions. Remove the MCP overlay first if it was applied (an older image ignores the MCP variables).

## 0.3.0

Why a minor version: new, user-visible behaviour (uploads from current SDKs, CopyObject, bulk delete, multi-range, long presigned URLs) without a breaking API change. **No database migration, and the object metadata sidecar keeps every 0.2.0 key**: a 0.2.0 image still runs on data written by 0.3.0 (rollback is `kubectl set image`). Objects sealed by 0.2.0 stay readable and new sealed objects are still written in the 0.2.0 format unless you opt in (see Changed).

### Rolling back to 0.2.0
Everything 0.3.0 wrote stays readable by 0.2.0 (rehearsed: plain, multipart, checksummed, copied, sealed format 1, public objects, stored headers; 0.2.0 can write again afterwards). One limitation: 0.2.0 never decoded object keys, so an object whose name has non-ASCII or reserved characters and was written by 0.3.0 is not addressable from its encoded URL under 0.2.0 (the file is not lost and is served again after rolling forward). Do not enable `AT_REST_FORMAT_VERSION=2` while 0.2.0 is the rollback target.

### Fixed
- **SSE-C was silently ignored.** A request with `x-amz-server-side-encryption-customer-*` headers (or the copy-source variants) was accepted and stored without the protection the client believed its own key gave it. It is now refused with `501 NotImplemented` before anything is read or written (after authentication, so anonymous callers learn nothing). Plain `x-amz-server-side-encryption` and `x-amz-storage-class` stay accepted and ignored, because default SDK settings send them.
- **Half-written uploads were visible.** The server's own temporary files (`.<name>.lv-s3-<purpose>-<hex>.tmp`, left by an upload in flight or after a crash) were listed by `ListObjects`, readable by key (also anonymously on a public bucket) and could block deleting a folder. They are now not objects at all: not listed, 404 on read, not a copy source, swept with their folder; a client key that uses the same grammar is refused with 400.
- **Uploads from current SDKs.** `aws-chunked` / `STREAMING-*` bodies (the default of recent AWS CLI, boto3 and `@aws-sdk/client-s3` over TLS) are decoded, including signed chunks and trailing checksums; 0.2.0 answered `501`. Chunk and trailer signatures are verified, a tampered body is `SignatureDoesNotMatch` and nothing is stored.
- **Presigned URLs lived 15 minutes at most**, whatever `X-Amz-Expires` said (the clock-skew window was applied to them). A presigned URL now lives for its signed `X-Amz-Expires` (up to `S3_PRESIGN_MAX_EXPIRES_SEC`, default 7 days). Header-signed requests keep the skew rule; a link dated in the future beyond the skew is still refused.
- **Keys with spaces, `+`, `%`, `#` or non-ASCII characters** were stored under their percent-encoded names. Keys are decoded exactly once; `%2520` is the key text `%20`, `+` stays `+`, a malformed escape or invalid UTF-8 is `400 InvalidURI`, a key over 1024 bytes is `400 KeyTooLongError`.
- **A truncated or corrupted upload could be stored.** `Content-MD5`, `x-amz-checksum-crc32|crc32c|sha1|sha256` and `x-amz-content-sha256` are verified (`BadDigest`, `InvalidDigest`, `XAmzContentSHA256Mismatch`); the object is published only after the digests match.
- Multipart ETag is the S3 value `md5(md5 of the parts)-N` (also for one part); the part list of `CompleteMultipartUpload` must match the uploaded parts (`400`) and their ETags (`InvalidPart`), and ETags are accepted as every client writes them (literal quote, `&quot;`, `&#34;` as rclone sends).
- A full disk answers a retryable `503 ServiceUnavailable` with `Retry-After` (no partial file, the previous object intact, no path in the message) instead of a 500.
- Admin API: a non-numeric id (`DELETE /service-accounts/None`, or `1e3`, which used to delete account 1000) is `400`, an unknown id `404`; never a 500 with SQL text.
- The rate limiter and the login lockout now use the client address Express derives from `TRUST_PROXY` (hop count) instead of the left-most `X-Forwarded-For` entry, which a client could forge.

### Added
- **`POST /buckets/{name}/maintenance/reseal`** (admin API): rewrites the format 1 sealed objects of an encrypt-at-rest bucket as the seekable format 2, one object at a time, restartable, without changing bytes, ETag (also multipart `md5-N`) or metadata. An object a client overwrites meanwhile is left alone (`changed`), a corrupted one is reported (`failed`) and left untouched. Format 2 cannot be read by 0.2.0: reseal only after the rollback line is no longer 0.2.0.
- **CopyObject and UploadPartCopy** (`x-amz-copy-source`, `x-amz-copy-source-range`, `x-amz-metadata-directive` COPY/REPLACE, copy-source conditions). The caller needs read permission on the source.
- **Object metadata** stored and returned on HEAD/GET: `x-amz-meta-*`, `Content-Encoding`, `Content-Language`, `Expires`, `Cache-Control`, `Content-Disposition`, checksums.
- **ListObjects v1**, **DeleteObjects** (`POST ?delete`, `Quiet`, per-key results and per-key authorisation), **GetBucketLocation**.
- **Multi-range requests** (`multipart/byteranges`; at most 100 ranges and at most twice the object size in total, otherwise the header is ignored like S3 does for abusive ranges).
- **Seekable encrypt-at-rest format (opt-in, `AT_REST_FORMAT_VERSION=2`)**: a MAC per 64 KiB chunk, so a `Range` read of a sealed object costs the range, not the whole file. Default stays the 0.2.0 format: **a 0.2.0 image cannot read format 2**, so do not enable it while 0.2.0 is the rollback target. Format 1 objects stay readable forever (a ranged read of one still verifies and decrypts from the start, as in 0.2.0).
- **Conditional writes**: `If-None-Match: *` and `If-Match` on PutObject, CopyObject and Complete (`412 PreconditionFailed`).
- **Per-bucket switch `allowActiveContentInline`** for HTML/SVG served inline (default off; the sandbox rule is unchanged otherwise).
- **Maintenance job** (`MAINTENANCE_ENABLED`, default on): aborts multipart uploads older than 7 days, removes stray temp files and orphan part directories (conservative: only our own temp names, only when old, never a user object).
- **Graceful shutdown**: on SIGTERM readiness fails first, running downloads and uploads finish (up to `SHUTDOWN_GRACE_MS`, default 25 s), then the process exits. `terminationGracePeriodSeconds` is 40.
- **Health on the S3 port** (`GET /health`, `/health/ready`, no credentials; `/health/ready` is `503` while draining or when free space is below `MIN_FREE_BYTES`, default 256 MiB). A bucket named `health` is unaffected.
- **Structured access log** (one JSON line per request: method, path without query, status, bytes, duration, client address, request id) that never contains a query string, header, signature or secret; `x-amz-request-id` on every answer.
- **`GET /metrics`** on the admin port in Prometheus text format (`METRICS_TOKEN` bearer, or loopback only when unset).
- Error and listing responses carry `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
- OpenSpec (`openspec/`) is the single place for roadmaps, plans and tasks; `docs/ROADMAP.md` is a pointer.

### Changed
- Sealed objects: nothing changes by default and nothing is migrated. Format 2 is opt-in (above).
- Signature Version 2 presigned URLs stay refused (SigV4 only). boto3 users must create the client with `Config(signature_version="s3v4")` for presigned URLs.

### Not planned
Versioning, ACL/policy/tagging/lock/replication/website APIs (`501`), SSE-C/KMS, more than one replica, response compression (the reverse proxy's job), Docker Hub multi-arch publishing (owner decision pending). Reasons: `docs/ROADMAP.md`.

### Known limitations
- `Recreate` deployment on one volume: there is a short gap without an S3 endpoint while the pod is replaced (measured in the release notes of the deployment).
- The HTTP readiness probe is not used in the manifest yet, because the rollback target (0.2.0) has no `/health/ready` on the S3 port; switch it in the release after this one.

## 0.2.0

Why a minor version: new, user-visible behaviour (Range, ETag, headers, safer serving of HTML/SVG) without a breaking API or schema change. No database migration; 0.1.x images run on the same data.

### Fixed
- GET/HEAD sent no `Content-Type`; with `nosniff` browsers could not open PDFs or images. The type is now stored on PutObject / multipart initiate / admin upload and resolved as stored type, extension, magic bytes, `application/octet-stream`.
- No `Range` support: single ranges (`a-b`, `a-`, `-n`) return `206` with `Content-Range`, unsatisfiable ranges `416`, `Accept-Ranges: bytes` everywhere, `If-Range` honoured; works on presigned URLs and encrypt-at-rest buckets.
- No `ETag` on GET/HEAD/PUT: quoted MD5, consistent with ListObjectsV2.
- `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since` (304 / 412).
- `response-content-type`, `response-content-disposition`, `response-cache-control` presign overrides (signed requests; see docs/object-serving.md).
- `Content-Disposition` and `Cache-Control` stored from PutObject and returned; PDFs, images, media and plain text default to `inline; filename=...`.
- Admin upload ignored the part's `Content-Type`.
- CopyObject (`x-amz-copy-source`) now answers a clear `501 NotImplemented` instead of `400 Upload file is empty`.
- aws-chunked / `STREAMING-*` PUTs were stored with their chunk framing (silent corruption); they now answer `501` (this guard existed only in a local `0.1.5-patched` image).

### Security
- HTML, SVG, XML, JS, CSS and similar active types are always served as `attachment` with `Content-Security-Policy: sandbox`, whatever the stored type or an override says (`S3_ALLOW_ACTIVE_CONTENT_INLINE=true` opts out).
- Anonymous requests cannot change the content type or cache control through `response-*` parameters; a valid presigned URL on a public bucket is recognised.
- `nosniff` is now set by the object response itself.
- Bucket listing on public buckets, SigV4 verification, bucket visibility and rate limits are unchanged.

### Added
- CORS: GET/HEAD (and preflight) of objects in public-read buckets is open to any origin without credentials; writes and private buckets keep the configured `CORS_S3_ORIGIN`.
- Default `Cache-Control: public|private, max-age=0, must-revalidate` when none is stored.
- The GitHub Actions `Release` workflow is removed; Jenkins builds the image (see README, Releases).
- `CORS` exposes `Content-Range`, `Accept-Ranges`, `Content-Type`, `Last-Modified`.
- Admin multipart initiate accepts an optional `contentType`.
- `Jenkinsfile`, `docs/object-serving.md`, `docs/ROADMAP.md`.

## 0.1.5 and earlier

See the git history.
