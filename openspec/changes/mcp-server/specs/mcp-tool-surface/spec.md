# Spec Delta

## Purpose
An AI agent can operate lv-s3 through a fixed, documented set of tools that reuse the admin services and never open a new privileged path.

## ADDED Requirements

### Requirement: Fixed tool set
The server SHALL expose exactly the tools listed in `docs/mcp.md` and MUST NOT expose a tool that runs a shell command, reads an arbitrary filesystem path, runs SQL or fetches a URL.

#### Scenario: Discovery
- **WHEN** a client calls `tools/list`
- **THEN** the result contains the 36 documented tools (12 read, 8 single-step write, 16 approval-gated), each with a strict JSON schema (`additionalProperties: false`) and none named like `exec`, `shell`, `sql`, `fetch` or `url`

### Requirement: Read tools
The server SHALL provide read-only tools for health, status, usage, audit, buckets, objects, service accounts and policies, each bounded by a page size cap and a total byte cap.

#### Scenario: Bounded listing
- **WHEN** `object_list` is called with `limit: 100000`
- **THEN** the call is rejected with a validation error naming the maximum (500)

#### Scenario: Head and bounded text read
- **WHEN** `object_get_text` targets an object larger than 1 MiB
- **THEN** the call fails with `too_large` and returns no content

#### Scenario: Binary read
- **WHEN** `object_get_base64` targets an object larger than 256 KiB
- **THEN** the call fails with `too_large` and the error suggests `presign_get`

### Requirement: Same services as the admin API
Every tool SHALL call the service classes the admin controllers call and MUST NOT access the storage root, the database or the sealed-object key material directly.

#### Scenario: Sealed bucket read
- **WHEN** `object_get_text` targets an object in an encrypt-at-rest bucket
- **THEN** the content is produced by the same `StorageService.getObjectStream` decrypt path as the admin download, or the call is refused when the bucket is sealed and `MCP_ALLOW_SEALED_READ` is not `true`

### Requirement: Non-destructive writes are single-step and bounded
`bucket_create` (always private), `object_put_text`, `object_put_base64` and `object_copy` SHALL execute in one call, MUST be audited, and MUST refuse payloads above the configured cap (default 256 KiB decoded) and keys that fail the S3 key rules.

#### Scenario: Oversized put
- **WHEN** `object_put_base64` carries more than 256 KiB of decoded data
- **THEN** the call fails with `too_large` and nothing is written

#### Scenario: Overwrite protection
- **WHEN** `object_put_text` targets an existing key without `overwrite: true`
- **THEN** the call fails with `exists` and the object is unchanged

#### Scenario: Copy cannot delete
- **WHEN** `object_copy` is called
- **THEN** the source object still exists afterwards and the destination is not overwritten unless `overwrite: true`

### Requirement: Presigned links are short-lived and least-privilege
`presign_get` and `presign_put` SHALL require a service account whose scope covers the bucket, MUST cap `expiresSec` at `MCP_PRESIGN_MAX_SEC` (default 3600) and MUST return the URL without the secret key.

#### Scenario: TTL above the cap
- **WHEN** `presign_get` is called with `expiresSec: 86400`
- **THEN** the call is rejected and names the cap

#### Scenario: Large upload path
- **WHEN** an agent needs to upload more than the put cap
- **THEN** `presign_put` returns a URL and the bytes never pass through MCP arguments

### Requirement: Approval-gated tool set
The following actions SHALL exist only as a `*_prepare` / `*_execute` pair: bucket delete, object delete, prefix delete, `publicRead` true, inline active content on, service account create, service account delete, service account permission change, service account key rotation.

#### Scenario: No one-step destructive tool
- **WHEN** `tools/list` is inspected
- **THEN** there is no tool named `bucket_delete`, `object_delete`, `bucket_set_public` or `service_account_create` without the `_prepare` / `_execute` suffix

### Requirement: Reducing exposure is single-step
Setting `publicRead` to false and turning inline active content off SHALL be single-step tools because they only reduce exposure.

#### Scenario: Make private
- **WHEN** `bucket_set_private` is called on a public bucket
- **THEN** the bucket becomes private and an audit entry is written
