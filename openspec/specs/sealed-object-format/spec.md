# sealed-object-format Specification

## Purpose
The on-disk format of encrypt-at-rest objects supports authenticated random access while keeping every previously written object readable.

## Requirements

### Requirement: Format v2 with per-chunk MACs
Sealed format version 2 SHALL split plaintext into 64 KiB chunks, encrypt with AES-256-CTR (counter = IV + chunk offset in blocks), and append a table of per-chunk HMAC-SHA256 values plus a final header MAC binding version, plaintext length, chunk size, IV and the chunk MAC table.

#### Scenario: Round trip
- **WHEN** objects of 0, 1, 65535, 65536, 65537 and 5 MiB bytes are written and read in a v2 bucket
- **THEN** every read returns the exact bytes

#### Scenario: Truncation and reordering
- **WHEN** the file is truncated, or two chunks are swapped on disk
- **THEN** reading fails with an integrity error (chunk MACs bind the chunk index)

### Requirement: Version 1 stays readable
The reader MUST keep decoding version 1 objects (magic `LVSE`, version byte 1) unchanged and the listing/HEAD code MUST report the correct logical size for both versions.

#### Scenario: Mixed bucket
- **WHEN** a bucket holds one v1 and one v2 object
- **THEN** both are listed with correct sizes and both can be read, ranged and copied

### Requirement: Rollback safety
Writing version 2 MUST be controlled by `AT_REST_FORMAT_VERSION` (default `1` in 0.3.0), so that data written after the 0.3.0 rollout can still be read by 0.2.0 until the operator opts in to v2 explicitly.

#### Scenario: Default
- **WHEN** no env is set
- **THEN** new sealed objects are written as v1 and stay readable by the previous release

#### Scenario: Opt-in
- **WHEN** `AT_REST_FORMAT_VERSION=2` is set
- **THEN** new sealed objects are v2 and ranged reads are O(range)

### Requirement: Lazy migration
An operator command (admin API `POST /buckets/:name/maintenance/reseal`) SHALL rewrite v1 objects as v2 one object at a time via temp file and atomic rename, and MUST be restartable and never touch an object that changed meanwhile.

#### Scenario: Reseal
- **WHEN** the reseal runs on a bucket with v1 objects
- **THEN** each becomes v2 with unchanged bytes, ETag and metadata; a crash in the middle leaves every object readable

#### Scenario: Object replaced while it is being resealed
- **WHEN** a client overwrites a key after its new sealed copy was built but before it is published
- **THEN** the reseal publishes nothing for that key, reports it as `changed`, and the client's object is what is served

#### Scenario: Corrupted object
- **WHEN** a v1 object fails its MAC during reseal
- **THEN** it is reported as `failed`, left byte for byte as it was, and the remaining objects are still processed

#### Scenario: Concurrent runs and plain buckets
- **WHEN** a second reseal of the same bucket starts while one runs, or the bucket is not encrypt-at-rest
- **THEN** the answer is 409 or 400 respectively and nothing is rewritten
