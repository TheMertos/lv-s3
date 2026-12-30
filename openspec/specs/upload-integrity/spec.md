# upload-integrity Specification

## Purpose
Uploads reach the disk bit-for-bit as the client sent them, or are refused with the S3 error the SDKs expect; ETags and checksums match what Amazon S3 would return.

## Requirements

### Requirement: aws-chunked bodies are decoded
The server SHALL decode request bodies sent with `x-amz-content-sha256` of `STREAMING-UNSIGNED-PAYLOAD-TRAILER`, `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` or `STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER` (and `Content-Encoding: aws-chunked`) for PutObject and UploadPart, and SHALL store only the decoded payload bytes.

#### Scenario: Unsigned-trailer upload from a current SDK
- **WHEN** a client PUTs a body framed as `hex-size\r\n data \r\n 0\r\n x-amz-checksum-crc32:<b64>\r\n\r\n` with `x-amz-decoded-content-length`
- **THEN** the response is 200 and a GET returns exactly the decoded bytes, with no chunk framing

#### Scenario: Object keeps no aws-chunked content encoding
- **WHEN** an upload carried `Content-Encoding: aws-chunked` or `aws-chunked, gzip`
- **THEN** the stored and returned `Content-Encoding` is empty or `gzip` respectively, never `aws-chunked`

### Requirement: Chunk and trailer signatures are verified
For `STREAMING-AWS4-HMAC-SHA256-PAYLOAD[-TRAILER]` the server MUST verify the signature of every chunk (chained from the request signature) and of the trailer, and MUST refuse the upload with `SignatureDoesNotMatch` when one is wrong.

#### Scenario: Tampered chunk
- **WHEN** one byte of a signed chunk is altered after signing
- **THEN** the response is 403 `SignatureDoesNotMatch` and no object is created or replaced

#### Scenario: Truncated stream
- **WHEN** the connection ends before the zero-length final chunk
- **THEN** no object is published and the temp file is removed

### Requirement: Declared lengths are enforced
The server MUST compare the decoded size with `x-amz-decoded-content-length` and refuse a mismatch with `IncompleteBody`, and MUST refuse a malformed chunk header with `InvalidRequest`.

#### Scenario: Length mismatch
- **WHEN** the decoded payload is shorter than `x-amz-decoded-content-length`
- **THEN** the response is 400 `IncompleteBody` and nothing is published

### Requirement: Content-MD5 is verified
When `Content-MD5` is present the server MUST compare it with the MD5 of the received payload before publishing and SHALL answer `BadDigest` on mismatch or `InvalidDigest` when the value is not base64 of 16 bytes.

#### Scenario: Matching digest
- **WHEN** PUT carries the correct `Content-MD5`
- **THEN** the response is 200 and the ETag is the quoted MD5 hex

#### Scenario: Corrupted body
- **WHEN** PUT carries a `Content-MD5` that does not match the body
- **THEN** the response is 400 `BadDigest`, the previous object (if any) is unchanged and no temp file is left behind

#### Scenario: Malformed digest
- **WHEN** `Content-MD5` is not valid base64 of 16 bytes
- **THEN** the response is 400 `InvalidDigest`

### Requirement: Additional checksums are verified
For `x-amz-checksum-crc32`, `-crc32c`, `-sha1` and `-sha256` (as header or as trailer) the server MUST compute the digest while streaming, compare before publishing, answer `BadDigest` on mismatch, SHALL store the value, and SHALL return it on GET/HEAD when the request has `x-amz-checksum-mode: ENABLED`.

#### Scenario: Each algorithm
- **WHEN** a body is uploaded with a correct checksum of each of CRC32, CRC32C, SHA1, SHA256
- **THEN** every upload is accepted and GET with `x-amz-checksum-mode: ENABLED` returns the same header

#### Scenario: Wrong checksum
- **WHEN** the declared checksum differs from the computed one
- **THEN** the response is 400 `BadDigest` and nothing is published

#### Scenario: Two checksums at once
- **WHEN** a request declares more than one `x-amz-checksum-*` value
- **THEN** the response is 400 `InvalidRequest`

### Requirement: Signed payload hash is verified
When `x-amz-content-sha256` is a 64-hex value the server MUST verify it against the SHA-256 of the received payload and SHALL answer `XAmzContentSHA256Mismatch` on mismatch.

#### Scenario: Wrong payload hash
- **WHEN** the signed `x-amz-content-sha256` does not match the body
- **THEN** the response is 400 `XAmzContentSHA256Mismatch` and nothing is published

### Requirement: Multipart ETag and part checksums
The ETag of a completed multipart object SHALL be the hex MD5 of the concatenated binary part MD5s followed by `-N` (N = number of parts), the server MUST return the same value on Complete, GET, HEAD and ListObjects, and parts MUST carry the checksum they were uploaded with.

#### Scenario: ETag format
- **WHEN** an object is uploaded in 3 parts and completed
- **THEN** the CompleteMultipartUpload ETag, a later HEAD ETag and the ListObjectsV2 ETag are all `"<32 hex>-3"` and equal to the value recomputed from the part ETags

#### Scenario: Complete lists wrong ETag
- **WHEN** CompleteMultipartUpload names a part with an ETag that differs from the stored one
- **THEN** the response is 400 `InvalidPart` and the upload stays open

#### Scenario: Part checksum round trip
- **WHEN** a part is uploaded with `x-amz-checksum-sha256` and ListParts is called
- **THEN** the part entry contains the same `ChecksumSHA256`

#### Scenario: Legacy multipart object
- **WHEN** an object completed by 0.2.0 (no stored multipart ETag) is read
- **THEN** its ETag stays the quoted MD5 of the file, unchanged
