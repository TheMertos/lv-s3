# Changelog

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
