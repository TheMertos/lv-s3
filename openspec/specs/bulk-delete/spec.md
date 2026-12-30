# bulk-delete Specification

## Purpose
Clients can remove many objects in one request with per-key results.

## Requirements

### Requirement: DeleteObjects
`POST /bucket?delete` with an XML `Delete` body of up to 1000 `Object/Key` entries SHALL delete each key (missing keys count as deleted, like S3) and return `DeleteResult` listing `Deleted` entries, or only `Error` entries in `Quiet` mode.

#### Scenario: Normal mode
- **WHEN** three existing keys and one missing key are sent
- **THEN** the response lists four `Deleted` entries and the objects and their metadata are gone

#### Scenario: Quiet mode
- **WHEN** `<Quiet>true</Quiet>` is set and all deletes succeed
- **THEN** the `DeleteResult` is empty

#### Scenario: Too many keys
- **WHEN** more than 1000 keys are sent
- **THEN** the response is 400 `MalformedXML`

### Requirement: Per-key authorisation
Each key MUST be authorised separately against the caller's IAM policy and a denied key SHALL be reported as an `Error` with code `AccessDenied` without aborting the other keys.

#### Scenario: Mixed permissions
- **WHEN** a policy allows `s3:DeleteObject` only on `tmp/*` and the request lists `tmp/a` and `keep/b`
- **THEN** `tmp/a` is deleted, `keep/b` is reported with `AccessDenied` and still exists

### Requirement: Body limits and validity
The server MUST refuse a body above 1 MiB, malformed XML and entity expansion (DOCTYPE) with `MalformedXML`, and SHALL verify `Content-MD5`/`x-amz-checksum-*` when present.

#### Scenario: XML bomb
- **WHEN** the body contains a DOCTYPE with entities
- **THEN** the response is 400 `MalformedXML` and nothing is deleted

#### Scenario: Reserved keys
- **WHEN** a key points into the reserved `.lv-s3/` area
- **THEN** it is reported as an `Error` and nothing is deleted
