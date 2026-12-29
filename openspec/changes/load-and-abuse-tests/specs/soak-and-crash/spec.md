# Spec Delta

## Purpose
Steady load does not leak, and a termination signal under load never leaves a visible half-written object.

## ADDED Requirements

### Requirement: Soak
A mixed steady load at about 50 % of the measured knee SHALL run for at least 30 minutes with RSS, fd count, event-loop lag and p99 latency sampled every 10 seconds, and the report MUST include a linear fit slope per metric.

#### Scenario: No leak trend
- **WHEN** the soak ends
- **THEN** the RSS slope is below 1 MiB per 10 minutes after the first 5 minutes of warm-up, the fd slope is 0, and p99 latency in the last 10 minutes is within 25 % of the first 10 minutes

### Requirement: Graceful termination under load
On `SIGTERM` during active uploads the server SHALL finish in-flight requests within `SHUTDOWN_GRACE_MS` and MUST leave no partial object visible.

#### Scenario: TERM during uploads
- **WHEN** 32 uploads of 64 MiB are in progress and the process receives `SIGTERM`
- **THEN** every upload that received `200` has the right SHA-256, every other upload left no visible object, and the process exits within the grace period plus 5 seconds with code 0

### Requirement: Hard kill leaves a consistent tree
After `SIGKILL` during active uploads the restarted server SHALL show no partially written object and the maintenance sweep MUST remove stray temp files.

#### Scenario: KILL during uploads
- **WHEN** 32 uploads are in progress and the process is killed with `SIGKILL`, then restarted on the same data
- **THEN** listing shows only objects that hash correctly, uploads that did not finish are absent, temp files older than the sweep age are removed, and the database passes `PRAGMA integrity_check`

### Requirement: Checksum round trip
Every object uploaded during any scenario SHALL be re-downloaded and hashed after the scenario.

#### Scenario: Zero mismatches
- **WHEN** a scenario ends
- **THEN** the number of objects whose SHA-256 differs from the source is 0 and the count of verified objects is reported

### Requirement: Verification script after the crash tests
The existing verification script SHALL pass against the restarted throwaway instance.

#### Scenario: Script
- **WHEN** `lvs3-verify-030.py` runs against the restarted instance
- **THEN** it reports all checks passed and leaves no temporary service account
