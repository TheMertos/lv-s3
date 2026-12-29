# Proposal

## Why

Recent AWS SDKs (boto3, aws-cli v2, @aws-sdk/client-s3 v3, Go, Java) send every PutObject as `aws-chunked` with a
trailing CRC checksum by default, so against lv-s3 0.2.0 they fail with `501 NotImplemented` unless the user
discovers `AWS_REQUEST_CHECKSUM_CALCULATION=when_required`. Separately, `Content-MD5` and `x-amz-checksum-*` are
accepted and then ignored, so a corrupted upload is stored and acknowledged. The multipart ETag is the MD5 of the
whole object, which breaks clients that recompute `md5(md5 parts)-N`. Conditional writes (`If-None-Match: *`) are
ignored, so two writers cannot coordinate.

## What Changes

- Decode `aws-chunked` request bodies: `STREAMING-UNSIGNED-PAYLOAD-TRAILER`, `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`
  (verify every chunk signature) and `STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER` (chunk signatures + trailer signature),
  including trailing `x-amz-checksum-*` headers. The decoded bytes are what is stored.
- Verify `Content-MD5` and `x-amz-checksum-crc32|crc32c|sha1|sha256` (header or trailer) while the body streams to the
  temp file; on mismatch refuse with `BadDigest` (or `InvalidDigest` for a malformed value) and publish nothing.
  Also `x-amz-content-sha256: <hex>` (signed payload hash) is verified instead of trusted.
- Part uploads verify the same headers and store the part checksum; `ListParts` and `CompleteMultipartUpload` return and
  check them.
- A completed multipart object has the ETag `"<md5(concat(part md5 bytes))>-<N>"`; the stored object keeps that ETag for
  GET/HEAD/List instead of recomputing the MD5 of the whole file.
- Conditional writes: `If-None-Match: *` and `If-Match: <etag>` on PutObject and CompleteMultipartUpload
  (`412 PreconditionFailed`, `409 ConditionalRequestConflict` for a concurrent writer).
- Responses to PutObject echo the verified `x-amz-checksum-*` value.

## Capabilities

### New Capabilities
- `upload-integrity`: decoding of streaming/chunked uploads, digest and checksum verification, multipart ETag and part checksums.
- `conditional-writes`: `If-None-Match` / `If-Match` preconditions on object creation.

### Modified Capabilities

## Impact

- `backend/src/modules/s3-api/s3.controller.ts`, new `backend/src/common/aws-chunked.ts`, `backend/src/common/checksums.ts`,
  `storage.service.ts` (hash while streaming, publish with precondition), `multipart.service.ts` (part checksums, `md5-N`).
- Object ETag now needs a stored value for multipart objects: the metadata sidecar gains an optional `etag` and `checksums`
  (backward compatible: 0.2.0 ignores unknown keys, objects without them keep the MD5-of-file ETag).
- No database migration. The `multipart_parts` table already stores `etag`; the checksum is kept in the part file sidecar.
