# conditional-writes Specification

## Purpose
Writers can coordinate through S3 preconditions so an object is not silently overwritten.

## Requirements

### Requirement: If-None-Match on writes
PutObject and CompleteMultipartUpload with `If-None-Match: *` MUST create the object only when the key does not exist and SHALL answer `412 PreconditionFailed` otherwise, leaving the existing object and its metadata untouched.

#### Scenario: Key free
- **WHEN** PUT with `If-None-Match: *` targets a missing key
- **THEN** the response is 200 and the object exists

#### Scenario: Key taken
- **WHEN** PUT with `If-None-Match: *` targets an existing key
- **THEN** the response is 412 `PreconditionFailed`, the old bytes and ETag remain and no temp file is left

#### Scenario: Concurrent creators
- **WHEN** two PUTs with `If-None-Match: *` for the same new key run at the same time
- **THEN** exactly one gets 200 and the other gets 412 or 409 `ConditionalRequestConflict`

### Requirement: If-Match on writes
PutObject and CompleteMultipartUpload with `If-Match: "<etag>"` MUST replace the object only when its current ETag equals the value, SHALL answer `404 NoSuchKey` when the key is missing and `412 PreconditionFailed` when the ETag differs.

#### Scenario: ETag matches
- **WHEN** PUT carries the current ETag in `If-Match`
- **THEN** the response is 200 and the new bytes are stored

#### Scenario: ETag differs
- **WHEN** PUT carries a stale ETag in `If-Match`
- **THEN** the response is 412 and the object is unchanged

### Requirement: Preconditions are evaluated before the payload is published
The server SHALL evaluate write preconditions at publish time under a per-key lock, so the check and the rename are atomic with respect to other writers of the same key.

#### Scenario: Large body refused late
- **WHEN** a body is fully received and the precondition has become false meanwhile
- **THEN** the temp file is removed and the response is 412
