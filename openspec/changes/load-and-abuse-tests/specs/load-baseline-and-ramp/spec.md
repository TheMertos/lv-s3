# Spec Delta

## Purpose
The throughput, latency and knee of the S3 port are measured, and the process stays healthy and returns to baseline after load.

## ADDED Requirements

### Requirement: Baseline measurements
The suite SHALL record requests per second, MB/s and p50, p95, p99 latency for small GET, PUT, HEAD and LIST (1 KiB to 64 KiB objects, concurrency 8, 60 seconds each), for a streaming 256 MiB PUT and GET with Range requests, and for a multipart upload of at least 64 parts.

#### Scenario: Small operations
- **WHEN** small GET, PUT, HEAD and LIST run at concurrency 8
- **THEN** the error rate is 0 % and p99 latency is below 500 ms for each

#### Scenario: Large streaming
- **WHEN** a 256 MiB object is uploaded and downloaded
- **THEN** every byte round-trips (SHA-256 equal), the process RSS never exceeds 700 MiB (streaming, not buffering), and a Range request returns exactly the requested bytes

#### Scenario: Multipart
- **WHEN** 64 parts of 5 MiB are uploaded and completed
- **THEN** the completed object's SHA-256 equals the source and no part file remains

### Requirement: Concurrency ramp
The suite SHALL ramp connections through 1, 10, 50, 200 and 500 (60 seconds each, mixed 70 % GET, 20 % PUT, 5 % HEAD, 5 % LIST) and MUST record the knee, defined as the lowest concurrency at which p99 latency exceeds 2 s or the error rate exceeds 1 %.

#### Scenario: No crash
- **WHEN** the ramp reaches 500 connections
- **THEN** the process stays alive, RSS stays below 1 GiB, there is no OOM kill and the container restart count is 0

#### Scenario: Clean errors
- **WHEN** the server sheds load
- **THEN** every failure is an S3 XML error (`SlowDown`, `ServiceUnavailable` or `RequestTimeout`) with status 503 or 408 and at most 0.1 % of requests end in a connection reset or an empty reply

#### Scenario: No leak
- **WHEN** load stops and 60 seconds pass
- **THEN** the open file descriptor count is within 5 of its pre-test value and RSS is within 150 MiB of its pre-test value after one forced idle period

### Requirement: Event loop and database
During the ramp the suite SHALL sample event-loop lag and SQLite busy errors and MUST report them.

#### Scenario: Lag budget
- **WHEN** the load is at half of the knee
- **THEN** the 99th percentile event-loop lag is below 200 ms and no request fails with a database-locked error
