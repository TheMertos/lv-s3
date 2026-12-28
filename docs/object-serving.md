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

## ETag, Last-Modified, conditional requests

- `ETag` is the quoted MD5 hex of the stored file: single PutObject, GET, HEAD and ListObjectsV2 agree. A completed multipart upload has the MD5 of the whole object (not Amazon's `md5-N`). In `encryptAtRest` buckets it is the MD5 of the sealed file (stable, not of the plaintext).
- `Last-Modified` has second resolution (HTTP date).
- `If-Match`, `If-Unmodified-Since` -> `412 PreconditionFailed`; `If-None-Match`, `If-Modified-Since` -> `304` (RFC 9110 order). Authentication is checked first: a private object without a signature is still 403.

## Range

`Accept-Ranges: bytes` on 200, 206 and HEAD. One range of the forms `a-b`, `a-` and `-n` returns `206` with `Content-Range`; `bytes=` past the end (or `-0`, or any range on an empty object) returns `416` `InvalidRange` with `Content-Range: bytes */size`. Malformed, non-`bytes` and multi-range requests are ignored (full `200`), like S3. `If-Range` (ETag or date) is honoured. Ranges also work on presigned URLs and sealed buckets (a sealed object is MAC-verified and decrypted from the start on every request).

## Uploads that are refused

`PUT` with `x-amz-content-sha256: STREAMING-*` or `Content-Encoding: aws-chunked` answers `501 NotImplemented` (the body carries chunk framing that is not decoded; storing it would corrupt the object). Send a plain body with `Content-Length`.
