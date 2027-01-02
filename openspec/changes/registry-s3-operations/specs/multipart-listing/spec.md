# Spec Delta

## Purpose
Clients can find multipart uploads that were started and never finished, so they can abort them.

## ADDED Requirements

### Requirement: ListMultipartUploads
`GET /bucket?uploads` SHALL answer `ListMultipartUploadsResult` with the open uploads of the bucket (key, upload id,
initiated time, storage class), ordered by key then initiation time, honouring `prefix`, `delimiter`, `key-marker`,
`upload-id-marker` and `max-uploads` (default and maximum 1000), with `IsTruncated`, `NextKeyMarker` and
`NextUploadIdMarker`. Completed and aborted uploads MUST NOT be listed.

#### Scenario: Paging
- **WHEN** four uploads are open and `max-uploads=2` is requested, then repeated with the returned markers
- **THEN** the two pages together contain each upload exactly once and only the first page is truncated

#### Scenario: Delimiter
- **WHEN** uploads exist under `a/` and `b/` and `delimiter=/` is sent without a prefix
- **THEN** the answer contains `CommonPrefixes` `a/` and `b/` and no `Upload` for those keys

#### Scenario: Abort
- **WHEN** an upload is aborted
- **THEN** it no longer appears and its part files are gone from disk

### Requirement: Authorisation
The request SHALL need `s3:ListBucket` on the bucket. A service account scoped to other buckets MUST get 403, a missing bucket 404 `NoSuchBucket`.

#### Scenario: Scoped account
- **WHEN** an account allowed only for bucket A lists uploads of bucket B
- **THEN** the answer is 403 `AccessDenied`
