# Spec Delta

## Purpose
Text-like responses are smaller on the wire without ever corrupting ranges, binary downloads or ETag semantics.

## ADDED Requirements

### Requirement: Compress compressible types only
GET responses of type `text/*`, `application/json`, `application/xml`, `application/javascript`, `image/svg+xml`, `application/xhtml+xml` and S3 XML listings SHALL be compressed with br (preferred when accepted) or gzip when `Accept-Encoding` allows and the body is at least 1 KiB.

#### Scenario: HTML
- **WHEN** a 50 KiB text file is requested with `Accept-Encoding: gzip`
- **THEN** the response has `Content-Encoding: gzip`, `Vary: Accept-Encoding` and decompresses to the original

#### Scenario: Listing
- **WHEN** a ListObjectsV2 XML above 1 KiB is requested with gzip
- **THEN** it is compressed

### Requirement: Never compress other content
The server MUST NOT compress `application/pdf`, archives, video, audio, raster images, `application/octet-stream`, any response with `Content-Encoding` already stored, any `Range` request (206) and any HEAD or 304.

#### Scenario: PDF
- **WHEN** a PDF is requested with `Accept-Encoding: gzip, br`
- **THEN** the bytes and `Content-Length` are unchanged and there is no `Content-Encoding`

#### Scenario: Range
- **WHEN** a text file is requested with `Range` and gzip
- **THEN** 206 with identity bytes

#### Scenario: Stored gzip
- **WHEN** an object stored with `Content-Encoding: gzip`
- **THEN** it is returned as stored, not double compressed

### Requirement: Validators stay correct
A compressed response MUST keep a usable validator: the ETag SHALL be made weak (prefix W/) when the body is transformed, conditional requests MUST still match against the stored ETag, and `Vary: Accept-Encoding` MUST be present on every representation that can vary.

#### Scenario: Conditional
- **WHEN** `If-None-Match` with the stored ETag on a compressible object
- **THEN** 304 as before

#### Scenario: Signed request
- **WHEN** a SigV4-signed GET with gzip accepted
- **THEN** the signature is not affected and the body decodes correctly
