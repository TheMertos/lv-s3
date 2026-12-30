# Design

## Context

`PutObject` streams `req` into a sibling temp file (`streamToFile`), malware-scans it, renames it into place and writes a
JSON sidecar `.lv-s3/meta/<sha256(key)>.json`. ETag is always `md5(file)` (cached by path/size/mtime). 0.2.0 refuses
`STREAMING-*`. Recent SDKs default to `aws-chunked` + trailing CRC32 (boto3 >= 1.36, aws-cli 2.23+, JS SDK 3.729+),
so this is the most visible gap. The sidecar is read by 0.2.0, which ignores unknown keys, so adding keys is backward compatible.

## Goals / Non-Goals

**Goals:** decode all three STREAMING variants, verify every digest while streaming (single pass, bounded memory),
produce Amazon-conformant errors, make multipart ETags `md5-N`, make writes conditional.
**Non-Goals:** versioning, `x-amz-checksum-type` FULL_OBJECT/COMPOSITE negotiation for multipart (we store part checksums
and return composite `<b64>-N` only for SHA1/SHA256/CRC32/CRC32C when all parts have one), SSE-C, object lock.

## Decisions

### Decode as a Transform in front of `streamToFile`
`createAwsChunkedDecoder({signed, trailer, verify})` is a `stream.Transform` that parses `hex[;chunk-signature=..]\r\n`
headers, emits payload bytes only, verifies each chunk signature via HMAC chaining and parses trailers. The request
stream is piped through it, then through a `DigestTransform` computing MD5/SHA-256/CRC32/CRC32C/SHA-1 as needed, then to the file.
*Alternative considered:* buffer the whole body in memory to decode - rejected, objects go up to 100 MiB per PUT and 64 MiB per part.
*Alternative considered:* ask clients to set `when_required` - rejected, that is the status quo bug.

### Chunk signatures need the request signature and the signing key
`SigV4Middleware.verify` already derives `kSigning`, `amzDate`, `scope` and the seed signature. It stores
`{kSigning, scope, amzDate, seedSignature}` on the request (`req.s3Signing`), which the decoder consumes. Chunk string-to-sign:
`AWS4-HMAC-SHA256-PAYLOAD\n<date>\n<scope>\n<prev sig>\n<sha256("")>\n<sha256(chunk)>`; trailer string-to-sign
`AWS4-HMAC-SHA256-TRAILER\n...\n<prev sig>\n<sha256(canonical trailer)>`. For `UNSIGNED-PAYLOAD-TRAILER` there is no chunk signature.
Presigned requests cannot use signed streaming (S3 does not allow it) and are refused with `InvalidRequest` if they claim it.

### Verification before publication, no partial files
Digests are finalised in `flush`. A mismatch rejects the pipeline, `streamToFile` already unlinks the temp file, and nothing
was renamed. The check happens before `publishPlaintextTemp`, so a bad upload never replaces a good object.

### Stored ETag
`ObjectMeta` gets optional `etag` (multipart `md5-N`) and `checksum: {algorithm, value}`. `getObjectInfo` returns the stored
`etag` when it exists AND the sidecar's recorded `size`+`mtimeMs` still match the file (a restored/overwritten file can never
carry a stale ETag); otherwise MD5 of file as before. 0.2.0 reads the sidecar, ignores the new keys and recomputes the MD5.
*Alternative considered:* new SQLite column - rejected, the sidecar travels with the volume and needs no migration.

### Conditional writes under a per-key lock
`StorageService` gets an in-process keyed mutex (`withKeyLock(bucket,key,fn)`), used around precondition check + rename + sidecar
write. One replica and SQLite make an in-process lock sufficient; a second replica would need a lock file and is documented as unsupported.
*Alternative considered:* `link()`/`O_EXCL` for create-only - kept as a defence in depth for `If-None-Match: *` (hard link of the
temp file fails with EEXIST), but cannot express `If-Match`, so the lock is the primary mechanism.

### Error mapping
`BadDigest` 400, `InvalidDigest` 400, `XAmzContentSHA256Mismatch` 400, `IncompleteBody` 400, `InvalidPart` 400,
`PreconditionFailed` 412, `ConditionalRequestConflict` 409, `SignatureDoesNotMatch` 403.

## Risks / Trade-offs

- Chunk-signature code is security relevant: mutation-checked (neutralise verify, a named test must fail).
- CRC32C is not in `node:crypto`; implemented with a table (Node 20 has no `zlib.crc32c`; `zlib.crc32` exists only from 22.2), covered by known vectors.
- An in-process lock does not protect against two pods; the deployment is single replica (strategy Recreate).
