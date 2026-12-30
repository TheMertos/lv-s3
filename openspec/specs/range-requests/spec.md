# range-requests Specification

## Purpose
Clients can fetch any part of an object efficiently, including sealed objects, with the exact HTTP semantics of S3.

## Requirements

### Requirement: Multi-range responses
A `Range: bytes=a-b,c-d` request with 2 to 16 satisfiable, ordered, non-overlapping ranges SHALL be answered `206` with `Content-Type: multipart/byteranges; boundary=...` and one part per range carrying its own `Content-Type` and `Content-Range`.

#### Scenario: Two ranges
- **WHEN** a client requests `bytes=0-9,100-109`
- **THEN** the body contains two parts whose bytes equal the source ranges and the total `Content-Length` is exact

#### Scenario: Too many or overlapping ranges
- **WHEN** more than 16 ranges or overlapping ranges are requested
- **THEN** the full object is returned with 200 (RFC 9110 permits ignoring Range)

#### Scenario: One unsatisfiable among valid
- **WHEN** one range is past the end and another is valid
- **THEN** only the valid range is served; if none is valid the response is 416

### Requirement: Range on sealed objects does not decrypt from the start
For objects stored in sealed format v2 the server MUST read only the chunks covering the range, verify those chunks' MACs, and seek the CTR counter, so the cost is proportional to the range size.

#### Scenario: Tail range of a large sealed object
- **WHEN** the last 1 KiB of a 64 MiB sealed v2 object is requested
- **THEN** the bytes are correct and the server reads at most the covering chunk(s) plus metadata (asserted with a read counter in a test)

#### Scenario: Tampered chunk
- **WHEN** a ciphertext byte inside the requested range is altered on disk
- **THEN** the response fails (connection closed before the bytes) and the tampered plaintext is never sent

#### Scenario: Legacy v1 object
- **WHEN** a v1 sealed object is read with or without Range
- **THEN** the bytes are correct (verified from the start as before)
