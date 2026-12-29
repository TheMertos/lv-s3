# Spec Delta

## Purpose
A release of lv-s3 to the Corenty cluster is repeatable, reversible and verified from outside.

## ADDED Requirements

### Requirement: Pre-release gates
A release candidate MUST pass backend lint, typecheck, unit and e2e tests, the frontend tests, the release script test, and the interoperability suite, with outputs stored under `lv-s3-reports/`.

#### Scenario: Gate failure
- **WHEN** any gate is red
- **THEN** no image is deployed and the cluster is left unchanged

### Requirement: Backup before rollout
Before the rollout the operator SHALL archive `/data` from the running pod to `/root/backups/lvs3-<UTC>.tgz`, verify its listing, and record the previous image digest as the rollback line.

#### Scenario: Backup verified
- **WHEN** deploy.sh runs
- **THEN** it prints the archive path, entry count and a `kubectl set image` rollback command with the previous digest before applying anything

### Requirement: Digest-pinned deploy and bounded downtime
The deployment SHALL reference the image by digest, only in namespace `corenty`, and the operator MUST state the measured window in which the S3 endpoint was unavailable.

#### Scenario: Rollout
- **WHEN** the new digest is applied
- **THEN** the pod becomes ready and an external probe log shows the first and last failing second

### Requirement: Backward compatible data
The new release MUST keep on-disk formats readable by the previous release (sidecar JSON, bucket meta file, database schema, sealed format v1 as default), and this MUST be demonstrated by starting the previous image on a copy of the migrated data.

#### Scenario: Rollback rehearsal
- **WHEN** the 0.2.0 image is started on a copy of the post-0.3.0 data directory
- **THEN** it serves the existing objects with correct types, ETags and ranges

### Requirement: Post-deploy verification
After rollout the operator SHALL run the 28-check script plus the new 0.3.0 checks against `https://cdn.corenty.com`, compare the public PDFs byte for byte with the local deliverables, and confirm bucket root 403 and anonymous PUT/DELETE 403.

#### Scenario: Byte equality
- **WHEN** a public PDF is downloaded
- **THEN** its SHA-256 equals the local file's
