# Spec Delta

## Purpose
Hostile or careless clients can slow themselves down but cannot take the service down, bypass the rate limiter or leave debris on disk.

## ADDED Requirements

### Requirement: Slow and half-open clients
The server SHALL survive 2 000 slowloris connections (one header byte every 10 seconds), 2 000 half-open connections and requests with a 1 MiB header block, and legitimate requests during the attack MUST keep p99 latency below 2 s.

#### Scenario: Slowloris
- **WHEN** 2 000 slow connections are held open for 120 seconds
- **THEN** health requests still answer 200 with p99 below 2 s, the slow connections are closed by the server timeouts, and the fd count returns to baseline within 60 seconds of the end

#### Scenario: Huge header
- **WHEN** a request carries 1 MiB of headers
- **THEN** it is answered 431 or the connection is closed, never 5xx, and the server stays up

### Requirement: Rate limit keys on the right address
The S3 and admin throttlers SHALL key on the address Express derives from `TRUST_PROXY` and MUST NOT let a client escape the limit by changing `X-Forwarded-For` when the proxy is not trusted.

#### Scenario: Spoof, proxy not trusted
- **WHEN** `TRUST_PROXY` is unset and one client sends 5 000 requests each with a different `X-Forwarded-For`
- **THEN** the requests are throttled as one client: the number answered 429 or 503 is at least 80 % of those above the configured limit

#### Scenario: Spoof, one trusted hop
- **WHEN** `TRUST_PROXY=1` and a client prepends changing addresses to `X-Forwarded-For` while a proxy appends the real one
- **THEN** all requests are counted against the appended address

#### Scenario: Many real clients
- **WHEN** `TRUST_PROXY=1` and 200 distinct appended addresses each send 10 requests
- **THEN** none of them is throttled

### Requirement: Aborted uploads leave nothing
A PUT whose client disconnects mid-body SHALL leave neither a visible object nor a temp file.

#### Scenario: 10 000 aborts
- **WHEN** 10 000 PUT requests are aborted after sending a random fraction of the body
- **THEN** a directory walk finds zero files matching `.lv-s3-*.tmp` older than the maintenance sweep age, no partial object is listed, and the fd count returns to baseline

### Requirement: Many objects
The server MUST list a bucket of 100 000 keys correctly and in bounded time.

#### Scenario: Pagination
- **WHEN** 100 000 keys are created and listed with `max-keys=1000` and continuation tokens
- **THEN** exactly 100 000 distinct keys are returned in sorted order, each page answers in under 3 s and RSS stays under 700 MiB

#### Scenario: Thousands of tiny objects
- **WHEN** 20 000 objects of 1 KiB are written at concurrency 16
- **THEN** all 20 000 are readable with the right SHA-256 and the write error rate is 0 %

### Requirement: Disk full
With a data volume capped at 256 MiB the server SHALL answer writes that do not fit with a clean 503 and leave no corrupt or partial object, and MUST resume normal operation when space is freed without a restart.

#### Scenario: Fill and recover
- **WHEN** writes continue until the volume is full, then objects are deleted
- **THEN** failing writes return `ServiceUnavailable` with `Retry-After`, existing objects still hash correctly, `/health/ready` reports not ready while below the free-space floor, and writes succeed again after space is freed
