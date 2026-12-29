# Spec Delta

## Purpose
Compatibility is proven with unmodified, current S3 clients and browsers, not only with the project's own tests.

## ADDED Requirements

### Requirement: CLI and SDK matrix
Before release the suite MUST run with default settings (including the default checksum behaviour of the current SDK) the operations put, get, ranged get, copy, move, list v1 and v2, multi delete, multipart (file above the part size), presign, and sync, using aws-cli v2, boto3, @aws-sdk/client-s3 v3, rclone and curl `--aws-sigv4`.

#### Scenario: Default checksum behaviour
- **WHEN** boto3 or aws-cli uploads a file without any compatibility env var
- **THEN** the upload succeeds and a download is byte-identical

### Requirement: Browser checks
The suite SHALL open, in a clean headless Chromium and Firefox, a public PDF, an image, an MP4 (with a seek), and an HTML object (which MUST download, not render), and a screenshot of each MUST be inspected.

#### Scenario: Public PDF
- **WHEN** the public pitch deck link is opened
- **THEN** the PDF viewer renders its first page

### Requirement: Test hygiene
Temporary service accounts SHALL be created through the admin API only for the run and deleted afterwards, no credential may be printed or stored in reports, and browser processes started by the run MUST be stopped by their recorded PIDs.

#### Scenario: Cleanup
- **WHEN** the run ends
- **THEN** the service account list equals the list before the run
