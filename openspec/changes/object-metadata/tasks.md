# Tasks

## 1. Red tests first
- [ ] 1.1 Unit tests for metadata parsing/validation (limits, control chars, aws-chunked stripping, Expires date)
- [ ] 1.2 e2e: x-amz-meta-* / Content-Encoding / Content-Language / Expires round trip on PUT, multipart, HEAD, GET; overwrite replaces
- [ ] 1.3 e2e: CopyObject COPY/REPLACE, same/cross bucket, plain to sealed, preconditions, self-copy, IAM denial on source
- [ ] 1.4 e2e: UploadPartCopy with and without range
- [ ] 1.5 e2e: per-bucket inline flag and admin download type/disposition
- [ ] 1.6 unit: 0.2.0-format sidecar still read; 0.3.0 sidecar keeps 0.2.0 keys

## 2. Implementation
- [ ] 2.1 Extend `ObjectMeta`, `cleanMeta`, read/write in `storage.service.ts`
- [ ] 2.2 Parse metadata headers (S3 controller, multipart initiate), return on GET/HEAD, response-* overrides
- [ ] 2.3 `StorageService.copyObject`, controller routing of `x-amz-copy-source`, `CopyObjectResult`
- [ ] 2.4 `MultipartService.uploadPartCopy`, `CopyPartResult`
- [ ] 2.5 IAM check for the copy source
- [ ] 2.6 Bucket flag: storage, admin API, DTO, OpenAPI, frontend toggle
- [ ] 2.7 Shared object response resolver; admin download uses it

## 3. Verification
- [ ] 3.1 Full suites green, saved
- [ ] 3.2 Mutation check: neutralise source `s3:GetObject` check; neutralise sandbox rule - named tests fail
- [ ] 3.3 Real clients: aws s3 cp/mv/sync with metadata, boto3 copy_object, JS SDK CopyObject, rclone copyto/moveto
- [ ] 3.4 `openspec validate object-metadata --strict`
