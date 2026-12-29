# Spec Delta

## Purpose
Operators can see health and traffic of the S3 port without secrets ending up in logs or metrics.

## ADDED Requirements

### Requirement: Health on the S3 port
`GET /health` and `GET /health/ready` on the S3 port SHALL answer without authentication and without touching object data, with the same body shape as the admin port, and MUST NOT shadow a bucket named `health` that is reached with a key path.

#### Scenario: Probe
- **WHEN** an unauthenticated GET of `/health`
- **THEN** 200 with ok true

#### Scenario: Bucket named health
- **WHEN** GET `/health/some-key` on a bucket called `health`
- **THEN** is still routed as an object request

### Requirement: Metrics
The admin port SHALL expose `GET /metrics` in Prometheus text format (requests by method and status class, bytes in/out, in-flight requests, free bytes of the volume, open multipart uploads) protected by `METRICS_TOKEN` bearer or restricted to loopback when unset, and MUST NOT contain keys, bucket contents or credentials.

#### Scenario: Token required
- **WHEN** `METRICS_TOKEN` is set and the request lacks it
- **THEN** 401

#### Scenario: Counters
- **WHEN** a PUT and a GET are performed
- **THEN** `lvs3_requests_total` increases for both

### Requirement: Log hygiene
S3 access logs SHALL be structured JSON with method, path (without query), status, duration, bytes, client IP and correlation id, and the logs MUST NOT contain `Authorization`, `X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`, secrets or request bodies.

#### Scenario: Presigned request
- **WHEN** a presigned GET is made
- **THEN** the log line has no `X-Amz-*` query values

#### Scenario: Auth failure
- **WHEN** a request with a bad signature
- **THEN** the log line holds the error code but not the signature

### Requirement: Response hardening
S3 XML error and list responses SHALL carry `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

#### Scenario: Error
- **WHEN** a 404 NoSuchKey
- **THEN** both headers are present

### Requirement: Admin API refuses malformed identifiers with a client error
Admin API routes that take a numeric identifier (service accounts, policies) MUST answer `400` with a message for a non-numeric id and `404` for an unknown one, and MUST NOT answer `500` or expose SQL text.

#### Scenario: Non-numeric service account id
- **WHEN** a client sends `DELETE /service-accounts/None`
- **THEN** the response is 400 and the body contains no SQL error text

#### Scenario: Unknown service account id
- **WHEN** a client sends `DELETE /service-accounts/99999`
- **THEN** the response is 404
