# Tasks

## 1. Red tests first
- [x] 1.1 Unit tests for the aws-chunked decoder (unsigned trailer, signed, signed+trailer, truncated, tampered, bad hex, oversize chunk) - red: `upload-integrity/red-units.txt`; also a fixture captured from real boto3 1.45.9
- [x] 1.2 Unit tests for CRC32, CRC32C (known vectors), SHA-1, SHA-256, MD5 digest transform and checksum header parsing
- [x] 1.3 e2e tests (red: `upload-integrity/red-e2e.txt`): Content-MD5 good/bad/malformed, each x-amz-checksum-*, content-sha256 mismatch, no temp files left, old object intact after a bad overwrite
- [x] 1.4 e2e tests: multipart ETag `md5-N`, InvalidPart, part checksums in ListParts, legacy multipart object keeps MD5 ETag
- [x] 1.5 e2e tests: If-None-Match * / If-Match, concurrent creators

## 2. Implementation
- [x] 2.1 `common/checksums.ts` (CRC32, CRC32C, digest transform, header parser)
- [x] 2.2 `common/aws-chunked.ts` decoder with signature chain; expose signing context from `SigV4Middleware`
- [x] 2.3 Wire the decoder + digests into PutObject and UploadPart; remove the 501 guard; strip `aws-chunked` from stored Content-Encoding
- [x] 2.4 Stored `etag`/`checksum` in the sidecar, `md5-N` on complete, ETag used by GET/HEAD/List
- [x] 2.5 Per-key lock and `If-None-Match` / `If-Match` in PutObject and Complete
- [x] 2.6 Error mapping and XML codes

## 3. Verification
- [x] 3.1 Full unit + e2e + lint + typecheck green; green output saved
- [x] 3.2 Mutation checks: skip chunk-signature verification, skip MD5 compare, skip checksum compare, skip precondition - each makes a named test fail
- [ ] 3.3 Real clients: aws-cli v2, boto3, @aws-sdk/client-s3, rclone with default checksum settings
- [ ] 3.4 `openspec validate upload-integrity --strict`
