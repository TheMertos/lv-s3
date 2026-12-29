# Spec Delta

## Purpose
Objects can be copied or moved on the server without downloading them, preserving or replacing their metadata.

## ADDED Requirements

### Requirement: CopyObject
`PUT /dest-bucket/dest-key` with `x-amz-copy-source: /src-bucket/src-key` (URL-encoded, optional `?versionId` ignored/refused) SHALL create the destination from the source bytes and answer `CopyObjectResult` with `ETag` and `LastModified`.

#### Scenario: Same bucket
- **WHEN** a client copies `a.txt` to `b/c.txt`
- **THEN** GET of the destination returns the same bytes and ETag and the source is unchanged

#### Scenario: Missing source
- **WHEN** the source key does not exist
- **THEN** the response is 404 `NoSuchKey`

#### Scenario: Copy onto itself
- **WHEN** source and destination are the same and the metadata directive is COPY without other changes
- **THEN** the response is 400 `InvalidRequest` (as S3), and with REPLACE it succeeds and replaces the metadata

### Requirement: Metadata directive
`x-amz-metadata-directive: COPY` (default) MUST carry over content type, disposition, encoding, language, cache control, expires and user metadata; `REPLACE` MUST take them from the request headers instead.

#### Scenario: COPY
- **WHEN** the source has `x-amz-meta-owner: mert` and `Content-Type: application/pdf`
- **THEN** the destination has the same type and metadata

#### Scenario: REPLACE
- **WHEN** REPLACE is requested with `Content-Type: text/plain` and `x-amz-meta-owner: x`
- **THEN** the destination has exactly the new type and metadata, not the source's

### Requirement: Copy preconditions and authorisation
`x-amz-copy-source-if-match`, `-if-none-match`, `-if-modified-since`, `-if-unmodified-since` MUST be evaluated against the source (`412 PreconditionFailed`), and a service account MUST hold `s3:GetObject` on the source and `s3:PutObject` on the destination, otherwise `AccessDenied` and nothing is copied.

#### Scenario: Source not readable
- **WHEN** a service account that may write bucket B but not read bucket A copies A/x to B/x
- **THEN** the response is 403 `AccessDenied` and B/x is not created

#### Scenario: Precondition
- **WHEN** `x-amz-copy-source-if-match` carries a wrong ETag
- **THEN** the response is 412 and nothing is copied

### Requirement: Encryption at rest on copy
Copying between buckets with different `encryptAtRest` settings MUST decrypt from the source and seal into the destination as required by its own bucket policy.

#### Scenario: Plain to sealed
- **WHEN** an object is copied from a plain bucket into an encryptAtRest bucket
- **THEN** the destination file on disk is sealed and GET returns the plaintext

### Requirement: UploadPartCopy
`PUT ?partNumber&uploadId` with `x-amz-copy-source` SHALL copy the whole source or `x-amz-copy-source-range: bytes=a-b` into the part and answer `CopyPartResult` with its ETag.

#### Scenario: Range copy
- **WHEN** a part is copied from bytes 0-1023 of a source
- **THEN** the part has 1024 bytes equal to the source range and CompleteMultipartUpload assembles it
