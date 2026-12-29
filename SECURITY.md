# Security Policy

Please **do not** open a public GitHub issue for vulnerabilities.

Report privately via [GitHub security advisories](https://github.com/TheMertos/lv-s3/security/advisories/new) on this repository.

## Security-relevant behaviour (0.3.0)

What an operator should know; details in `docs/object-serving.md` and `CHANGELOG.md`.

- **Presigned URLs live for their signed `X-Amz-Expires`** (default cap 7 days, `S3_PRESIGN_MAX_EXPIRES_SEC`). Before 0.3.0 they silently died after 15 minutes. A leaked link is therefore usable for as long as it was signed for: sign short links for sensitive objects, and rotate the service account to revoke every link it signed. Header-signed requests keep the 15 minute clock-skew window (`S3_SIGV4_MAX_SKEW_SEC`); a link dated in the future beyond that is still refused. The clock-skew message does not reveal whether a key exists.
- **Uploads are verified before they become visible.** Every body (also `aws-chunked`) goes to a temporary file and is published only after `Content-MD5`, `x-amz-checksum-*` and the payload hash matched; a failed upload leaves an existing object untouched. Chunk and trailer signatures of streaming uploads are verified.
- **Authorisation of bulk and copy operations.** `DeleteObjects` is authorised per key (a prefix-scoped service account cannot delete outside its prefix and learns nothing about other buckets). `CopyObject` and `UploadPartCopy` need read permission on the source as well as write permission on the destination.
- **Active content is never shown inline by default.** HTML, SVG and XML objects are served as a download with `Content-Security-Policy: sandbox` and `nosniff`, also from the admin download. The per-bucket switch `allowActiveContentInline` lifts this for one bucket; use it only for a bucket served from an origin without cookies or credentials.
- **Object keys are decoded exactly once** and may not contain dot segments, NUL, backslash or exceed 1024 bytes. The server's own temporary files (`.<name>.lv-s3-<purpose>-<32 hex>.tmp`) are not objects: they are never listed, read, copied or accepted as a key.
- **Encrypt-at-rest.** Objects are sealed with AES-256-CTR and an HMAC. Format 2 (`AT_REST_FORMAT_VERSION=2`, opt-in) authenticates every 64 KiB chunk and the chunk table, so a ranged read verifies only what it returns. Format 1 stays readable. Encrypted buckets cannot be made public.
- **Errors and logs carry no internals.** The S3 port answers S3 XML errors only (no stack traces, paths or SQL). The access log contains method, path without the query string, status, size, client IP and a server-generated request id: never the `Authorization` header or a signature. A full disk is a retryable `503` with a fixed message.
- **Client IP** for rate limiting and lockout is the one Express derives from `TRUST_PROXY` (number of trusted hops), never the left-most `X-Forwarded-For` value, which a client can forge.

Not provided: bucket policies and ACLs, tagging, object lock, replication and `ListObjectVersions` are answered `501 NotImplemented`; `GetBucketVersioning` answers "not enabled"; Signature Version 2 is refused (`403`). Requests with **SSE-C** headers (`x-amz-server-side-encryption-customer-*`, also the copy-source variants) are refused with `501`, never stored without the protection the client asked for; plain `x-amz-server-side-encryption` and `x-amz-storage-class` are ignored without echo (encryption is the per-bucket `encryptAtRest` flag). See `openspec/changes/release-0-3-0/specs/scope-and-non-goals/spec.md`.
