# Spec Delta

## Purpose
Operators decide per bucket whether HTML/SVG may render inline, and every download path obeys the same safety rule.

## ADDED Requirements

### Requirement: Per-bucket inline flag
A bucket SHALL have an `allowActiveContentInline` flag (default false) settable through the admin API; when true, active content types of that bucket MAY be served `inline` by the S3 port and the env `S3_ALLOW_ACTIVE_CONTENT_INLINE` MUST only provide the default for buckets that never set the flag.

#### Scenario: One bucket opted in
- **WHEN** bucket `site` has the flag and bucket `files` does not, each holding `index.html`
- **THEN** `site` serves it inline and `files` serves it as attachment with `Content-Security-Policy: sandbox`

#### Scenario: Flag survives restart and old reader
- **WHEN** the flag is stored in the bucket meta file
- **THEN** it is read after restart, and 0.2.0 ignores the unknown key

### Requirement: Admin download uses the stored type
The admin object download endpoint MUST send the resolved content type (stored, extension, magic bytes) and `X-Content-Type-Options: nosniff`, and MUST apply the same active-content rule (attachment + sandbox CSP) unless the bucket allows inline.

#### Scenario: PDF download
- **WHEN** an admin downloads a PDF through the admin API
- **THEN** `Content-Type: application/pdf` is returned with `Content-Disposition: attachment`

#### Scenario: HTML download
- **WHEN** an admin downloads an HTML object
- **THEN** it is `attachment` with the sandbox CSP
