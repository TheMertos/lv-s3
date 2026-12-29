# Spec Delta

## Purpose
Abandoned uploads and stray temp files do not accumulate forever.

## ADDED Requirements

### Requirement: Abort stale multipart uploads
A background job SHALL abort `in_progress` multipart uploads with no activity for `MULTIPART_ABORT_AFTER_HOURS` (default 168, 0 disables) and delete their part files and pending metadata, independent of lifecycle rules.

#### Scenario: Old upload
- **WHEN** an upload is 8 days old and the default applies
- **THEN** it is aborted and its directory is gone

#### Scenario: Fresh upload
- **WHEN** an upload with a part uploaded one hour ago
- **THEN** it is untouched

### Requirement: Remove stray files
The job MUST delete `.lv-s3-*.tmp` files older than 1 hour and part directories under `.lv-s3/multipart/` that have no database row, and MUST NOT delete anything else.

#### Scenario: Orphan directory
- **WHEN** a part directory exists without a DB upload
- **THEN** it is removed after the grace period

#### Scenario: Live temp file
- **WHEN** a temp file younger than one hour
- **THEN** it is kept (an upload may be writing it)

### Requirement: Schedule and safety
The job SHALL run at startup (after a delay) and every `CLEANUP_INTERVAL_MIN` (default 60), be single-flight, log counts only (no keys), and be disabled with `CLEANUP_ENABLED=false`.

#### Scenario: Overlap
- **WHEN** a run is still active when the timer fires
- **THEN** the second run is skipped
