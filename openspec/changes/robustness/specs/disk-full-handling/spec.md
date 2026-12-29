# Spec Delta

## Purpose
A full or failing volume produces a clean, retryable S3 error and leaves no partial object or temp file behind.

## ADDED Requirements

### Requirement: Errno mapping
Write failures with `ENOSPC`, `EDQUOT` or `EFBIG` during PutObject, UploadPart, CopyObject or CompleteMultipartUpload SHALL be answered with S3 error `ServiceUnavailable` (503, `Retry-After: 30`) for ENOSPC/EDQUOT and `InternalError` (500) for other I/O errors, never a stack trace.

#### Scenario: Disk full during PUT
- **WHEN** the destination volume returns ENOSPC mid-stream
- **THEN** the response is 503 XML `ServiceUnavailable`, the old object is intact and no `.tmp` file remains

#### Scenario: Other I/O error
- **WHEN** the write fails with EIO
- **THEN** the response is 500 `InternalError` and cleanup still runs

### Requirement: No partial files
A failed upload MUST remove its temp file, its part file (for UploadPart) and a half-written sidecar, and MUST NOT replace the existing object.

#### Scenario: Complete fails on assembly
- **WHEN** assembling parts hits ENOSPC
- **THEN** the multipart upload stays `in_progress`, parts remain for a retry and no target file exists

### Requirement: Readiness reflects space
`/health/ready` SHALL report storage `ok:false` when free space on the storage volume is below `MIN_FREE_BYTES` (default 256 MiB), so operators and probes see the condition before writes fail.

#### Scenario: Low space
- **WHEN** free space is below the threshold
- **THEN** readiness reports the storage check as failed with the free byte count
