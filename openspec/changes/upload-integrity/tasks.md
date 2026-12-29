# Tasks

## 1. Red tests first
- [ ] 1.1 Unit tests for the aws-chunked decoder (unsigned trailer, signed, signed+trailer, truncated, tampered, bad hex, oversize chunk) - save failing output to `lv-s3-reports/upload-integrity/red-*.txt`
- [ ] 1.2 Unit tests for CRC32, CRC32C (known vectors), SHA-1, SHA-256, MD5 digest transform and checksum header parsing
- [ ] 1.3 e2e tests: Content-MD5 good/bad/malformed, each x-amz-checksum-*, content-sha256 mismatch, no temp files left, old object intact after a bad overwrite
- [ ] 1.4 e2e tests: multipart ETag `md5-N`, InvalidPart, part checksums in ListParts, legacy multipart object keeps MD5 ETag
- [ ] 1.5 e2e tests: If-None-Match * / If-Match, concurrent creators

## 2. Implementation
- [ ] 2.1 `common/checksums.ts` (CRC32, CRC32C, digest transform, header parser)
- [ ] 2.2 `common/aws-chunked.ts` decoder with signature chain; expose signing context from `SigV4Middleware`
- [ ] 2.3 Wire the decoder + digests into PutObject and UploadPart; remove the 501 guard; strip `aws-chunked` from stored Content-Encoding
- [ ] 2.4 Stored `etag`/`checksum` in the sidecar, `md5-N` on complete, ETag used by GET/HEAD/List
- [ ] 2.5 Per-key lock and `If-None-Match` / `If-Match` in PutObject and Complete
- [ ] 2.6 Error mapping and XML codes

## 3. Verification
- [ ] 3.1 Full unit + e2e + lint + typecheck green; green output saved
- [ ] 3.2 Mutation checks: skip chunk-signature verification, skip MD5 compare, skip checksum compare, skip precondition - each makes a named test fail
- [ ] 3.3 Real clients: aws-cli v2, boto3, @aws-sdk/client-s3, rclone with default checksum settings
- [ ] 3.4 `openspec validate upload-integrity --strict`
