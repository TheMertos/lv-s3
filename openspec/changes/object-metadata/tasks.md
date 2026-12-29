# Tasks

## 1. Red tests first
- [x] 1.1 Unit tests for metadata parsing/validation (limits, control chars, aws-chunked stripping, Expires date) (`common/object-metadata.spec.ts`; red `object-metadata/red-units.txt`)
- [x] 1.2 e2e: x-amz-meta-* / Content-Encoding / Content-Language / Expires round trip on PUT, multipart, HEAD, GET; overwrite replaces (`test/object-metadata.e2e-spec.ts`; red `red-e2e.txt`)
- [x] 1.3 e2e: CopyObject COPY/REPLACE, same/cross bucket, plain to sealed, preconditions, self-copy, IAM denial on source (`object-metadata.e2e-spec.ts`, `iam-new-ops.e2e-spec.ts`, `sealed-formats.e2e-spec.ts`; `common/copy-source.spec.ts` red `red-copy-source-units.txt`)
- [x] 1.4 e2e: UploadPartCopy with and without range (`object-metadata.e2e-spec.ts`)
- [x] 1.5 e2e: per-bucket inline flag and admin download type/disposition (`object-metadata.e2e-spec.ts`, `test/admin-download.e2e-spec.ts` 9 tests; red `red-admin-download.txt`, green `green-admin-download.txt`; console switch: `frontend/src/pages/BucketsPage.active-content.test.tsx` 7 tests, red `release/red-frontend-active-content.txt`)
- [x] 1.6 unit: 0.2.0-format sidecar still read; 0.3.0 sidecar keeps 0.2.0 keys (`storage-meta-compat.spec.ts`, mutation `mutation-sidecar-compat.txt`; end to end by the rollback rehearsal `release/rollback-rehearsal.txt`)

## 2. Implementation
- [x] 2.1 Extend `ObjectMeta`, `cleanMeta`, read/write in `storage.service.ts`
- [x] 2.2 Parse metadata headers (S3 controller, multipart initiate), return on GET/HEAD, response-* overrides
- [x] 2.3 `StorageService.copyObject`, controller routing of `x-amz-copy-source`, `CopyObjectResult`
- [x] 2.4 `MultipartService.uploadPartCopy`, `CopyPartResult`
- [x] 2.5 IAM check for the copy source (`iam-new-ops.e2e-spec.ts`)
- [x] 2.6 Bucket flag: storage, admin API, DTO, OpenAPI, frontend toggle (`PUT /buckets/{name}/active-content`; Switch column in `BucketsPage.tsx`; vitest 7 tests, frontend suite 11 files / 22 tests)
- [x] 2.7 Shared object response resolver; admin download uses it (`BucketsService.resolveDownloadType` uses the S3 port's `chooseStoredContentType`; the response assembly is not a single shared function: the admin download is always an attachment, so only the type/active-content rule is shared)

## 3. Verification
- [x] 3.1 Full suites green, saved (`release/green-gate-final2.txt`: tsc 0, eslint 0, unit 68 suites / 711 tests, e2e 22 suites / 390 tests; 3 more full e2e runs `release/e2e-repeat-3x.txt`)
- [x] 3.2 Mutation check: neutralise source `s3:GetObject` check; neutralise sandbox rule - named tests fail (`mutation-object-metadata-v3.txt` 0 uncovered; `mutation-admin-download.txt` 3/3; the one single-layer survivor, 'result not checked to stay inside the bucket', is a third layer behind the segment and NUL/backslash checks and cannot be reached by any input: documented in design.md)
- [x] 3.3 Real clients: aws s3 cp/mv/sync with metadata, boto3 copy_object, JS SDK CopyObject, rclone copyto/moveto (aws-cli v2 14/14 `release/interop-awscli-final.txt`, boto3 18/18, JS SDK 14/14 `interop-js-final.txt`, rclone 13/13 `interop-rclone-rerun.txt`, curl+aws-cli v1 15/15 `interop-curl-final.txt`)
- [ ] 3.4 `openspec validate object-metadata --strict`
