# Object serving (GET / HEAD / PUT headers)

Behaviour of the S3 port (9000) for object reads and writes, since 0.2.0. Everything here is covered by `backend/test/object-serving.e2e-spec.ts`.

## Where metadata lives

Per-object HTTP metadata is a small JSON sidecar beside the data, not a database row:

```
<STORAGE_ROOT>/<bucket>/.lv-s3/meta/<sha256(key)>.json   {contentType, contentDisposition, cacheControl}
<STORAGE_ROOT>/<bucket>/.lv-s3/mpu/<uploadId>.json       pending metadata of a multipart upload
```

- No schema migration: the database is unchanged, 0.1.x images keep running on the same volume and data (they never list or serve `.lv-s3*`).
- It travels with the volume backup. Objects stored before 0.2.0 have no sidecar and still work (type from extension, then magic bytes).
- An overwrite replaces the metadata (a missing header clears it); DELETE and lifecycle expiry remove it.
- The `content-type/<sha256>` files of the unreleased `0.1.5-patched` build are read as a fallback.

## Content-Type

Stored on `PutObject`, on `CreateMultipartUpload` (`POST ?uploads`), and by the admin upload (multipart part type).
Malformed values (not `type/subtype[; params]`, CR/LF, non-ASCII, over 512 bytes) are dropped, never echoed.

Resolution on GET/HEAD, first hit wins:

1. `response-content-type` (signed requests only, below)
2. the stored type, unless it is generic (`application/octet-stream`, `binary/octet-stream`, `application/x-www-form-urlencoded`: what `curl` and browsers send when the caller did not choose)
3. the key extension (built-in table: documents, images, media, web, archives, data)
4. magic bytes of the first 4 KiB (plaintext buckets)
5. `application/octet-stream`

`text/*` and `application/json` without a charset get `; charset=utf-8`. `X-Content-Type-Options: nosniff` is always sent.

## Content-Disposition and active content (XSS rule)

User-controlled content must not run on the S3 origin. Types a browser can execute script from are **active**:
`text/html`, `application/xhtml+xml`, `image/svg+xml`, `text/xml`, `application/xml`, any `*+xml`, `text/javascript`/`application/javascript`, `text/css`, `application/wasm` and a few legacy ones.

For an active type the response is **always** `Content-Disposition: attachment; filename=...` plus `Content-Security-Policy: sandbox; default-src 'none'`, whatever the stored value or a `response-content-disposition: inline` says. Loading an SVG through `<img>` or a script through `<script src>` still works (subresource loads ignore the disposition).
Set `S3_ALLOW_ACTIVE_CONTENT_INLINE=true` only when the S3 host is a dedicated origin without cookies or credentials.

Other types: stored `Content-Disposition` (`inline`/`attachment` only), else `inline; filename="..."` for PDFs, images, audio, video, `text/plain`, JSON; nothing for other types (zip etc.). `Cache-Control` is returned as stored.

## `response-*` overrides

- `response-content-disposition`: any request (it can only change `inline`/`attachment`, and the active-content rule above still wins).
- `response-content-type`, `response-cache-control`: only on requests that carried a **valid** signature (SigV4 header or presigned URL, also on public buckets). On anonymous requests they are ignored, so nobody can craft a public link that makes stored bytes be read as another type. (Amazon answers 400; we ignore.)
- Values with control characters or a wrong disposition type are ignored.

## Metadata stored with the object

`PutObject`, `CreateMultipartUpload` and `CopyObject` (directive `REPLACE`) store `Content-Type`, `Content-Disposition`, `Cache-Control`, `Content-Encoding`, `Content-Language`, `Expires` and `x-amz-meta-*`; GET and HEAD return them (only values that were set are sent). Values with control characters, a malformed date or an excess size are dropped, not echoed. `aws-chunked` is never stored as `Content-Encoding`. A later PutObject of the same key replaces all of it. The sidecar keeps every 0.2.0 field, so 0.2.0 can still read what 0.3.0 wrote.

## CopyObject and UploadPartCopy

`PUT /<bucket>/<key>` with `x-amz-copy-source: /<bucket>/<key>` copies on the server. `x-amz-metadata-directive: COPY` (default) keeps the source metadata, `REPLACE` takes it from the request. `x-amz-copy-source-if-match`, `-if-none-match`, `-if-modified-since`, `-if-unmodified-since` are honoured (`412`). Copying an object onto itself needs `REPLACE`. The caller needs **read permission on the source** (IAM `s3:GetObject`) and write permission on the destination. A plain source can be copied into an `encryptAtRest` bucket and back. `UploadPartCopy` takes `x-amz-copy-source-range: bytes=a-b`.

## ETag, Last-Modified, conditional requests

- `ETag` is the quoted MD5 hex of the stored file for a single PutObject (GET, HEAD and listings agree). A completed multipart upload has Amazon's value `md5(concatenated binary part md5s)-N`, also for a single part. In `encryptAtRest` buckets it is the MD5 of the sealed file (stable, not of the plaintext).
- `Last-Modified` has second resolution (HTTP date).
- `If-Match`, `If-Unmodified-Since` -> `412 PreconditionFailed`; `If-None-Match`, `If-Modified-Since` -> `304` (RFC 9110 order). Authentication is checked first: a private object without a signature is still 403.
- **Conditional writes**: `If-None-Match: *` on PutObject, CopyObject and CompleteMultipartUpload creates only if the key does not exist (`412` otherwise); `If-Match: "<etag>"` replaces only the version you saw. Concurrent writers of one key are serialised in the process.

## Range

`Accept-Ranges: bytes` on 200, 206 and HEAD. One range of the forms `a-b`, `a-` and `-n` returns `206` with `Content-Range`. **Several ranges** (`bytes=0-3,10-13`) return `206 multipart/byteranges` with one part per range; at most 100 ranges and at most twice the object size in total, otherwise the header is ignored and the whole object is returned (like S3 for abusive ranges). A range that starts past the end is dropped from a set; when none is satisfiable (or `-0`, or any range on an empty object) the answer is `416` `InvalidRange` with `Content-Range: bytes */size`. Malformed and non-`bytes` headers are ignored (full `200`). `If-Range` (ETag or date) is honoured. Ranges also work on presigned URLs and sealed buckets: a sealed object in format 1 is MAC-verified and decrypted from the start on every request; in format 2 (`AT_REST_FORMAT_VERSION=2`) only the chunks that cover the range are read and verified.

## Uploads and their integrity

`aws-chunked` bodies (`x-amz-content-sha256: STREAMING-UNSIGNED-PAYLOAD-TRAILER`, `STREAMING-AWS4-HMAC-SHA256-PAYLOAD[-TRAILER]`) are decoded; chunk and trailer signatures are verified and the stored object holds only the decoded payload. The declared `x-amz-decoded-content-length` and the size limit apply to the decoded bytes. The bytes are written to a temporary file and published only after every digest has matched: `Content-MD5` (`BadDigest`, `InvalidDigest`), `x-amz-checksum-crc32|crc32c|sha1|sha256` (also as a trailer) and `x-amz-content-sha256`. A mismatch stores nothing and leaves an existing object untouched. The checksum is stored and returned on GET/HEAD (`x-amz-checksum-*`). A full disk answers `503 ServiceUnavailable` with `Retry-After`; a key above 1024 bytes `400 KeyTooLongError`; a body above `S3_MAX_SINGLE_PUT_BYTES` `400 EntityTooLarge` (use multipart).

## Inline active content per bucket

The active-content rule above is global. A bucket can opt out for itself with `allowActiveContentInline` (admin API `PUT /buckets/{name}/active-content`; the console shows the switch): its HTML, SVG and similar objects are then served inline from the S3 origin. Leave it off unless that bucket is on an origin without cookies or credentials.
