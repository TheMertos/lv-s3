# Spec Delta

## Purpose
Everything a client attaches to an object besides its bytes survives storage and is returned on read, as Amazon S3 does.

## ADDED Requirements

### Requirement: User metadata is stored and returned
PutObject and CreateMultipartUpload SHALL store every `x-amz-meta-<name>` header (name lower-cased) and GET and HEAD MUST return each as `x-amz-meta-<name>` with the stored value.

#### Scenario: Round trip
- **WHEN** an object is PUT with `x-amz-meta-owner: mert` and `x-amz-meta-ticket: 42`
- **THEN** GET and HEAD return both headers with those values

#### Scenario: Overwrite replaces metadata
- **WHEN** the key is PUT again without any `x-amz-meta-*`
- **THEN** HEAD returns none of the old user metadata

#### Scenario: Multipart
- **WHEN** metadata is given on CreateMultipartUpload and the upload is completed
- **THEN** HEAD of the object returns that metadata

### Requirement: User metadata is bounded and sanitised
The server MUST refuse a request whose `x-amz-meta-*` headers total more than 2048 bytes (names and values) with `MetadataTooLarge`, and MUST drop values containing control characters or non-ASCII bytes instead of echoing them.

#### Scenario: Too large
- **WHEN** the metadata headers exceed 2048 bytes in total
- **THEN** the response is 400 `MetadataTooLarge` and nothing is stored

#### Scenario: Header injection attempt
- **WHEN** a metadata value contains CR or LF
- **THEN** the value is not stored and no response header is injected

### Requirement: Representation headers are stored and returned
`Content-Encoding`, `Content-Language` and `Expires` SHALL be stored on write and returned on GET/HEAD, malformed values MUST be dropped, and `aws-chunked` MUST be removed from a stored `Content-Encoding`.

#### Scenario: Gzip object
- **WHEN** an object is PUT with `Content-Encoding: gzip` and `Content-Language: de`
- **THEN** GET returns both headers and the unchanged compressed bytes

#### Scenario: Expires
- **WHEN** an object is PUT with a valid HTTP date in `Expires`
- **THEN** GET and HEAD return the same `Expires`; an invalid date is dropped

### Requirement: Response overrides
`response-content-encoding`, `response-content-language` and `response-expires` SHALL be honoured on verified (signed) requests only, like the existing `response-*` parameters.

#### Scenario: Anonymous override ignored
- **WHEN** an anonymous public GET carries `response-content-encoding=gzip`
- **THEN** the response has no such override

### Requirement: Sidecar compatibility
New metadata fields MUST be added to the existing sidecar JSON without removing or renaming 0.2.0 keys, so that the previous image keeps serving the same data.

#### Scenario: Old reader
- **WHEN** a sidecar written by 0.3.0 with user metadata is read by the 0.2.0 reader
- **THEN** content type, disposition and cache control are still read correctly
