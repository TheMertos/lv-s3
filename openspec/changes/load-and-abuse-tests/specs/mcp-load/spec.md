# Spec Delta

## Purpose
The MCP server stays bounded and responsive when many clients, floods of calls, big arguments or hostile authentication attempts hit it.

## ADDED Requirements

### Requirement: Concurrent sessions
The HTTP listener SHALL serve 100 concurrent MCP sessions each issuing read tool calls for 60 seconds with an error rate of 0 % (excluding deliberate `rate_limited` answers) and p99 latency below 1 s for read tools.

#### Scenario: 100 sessions
- **WHEN** 100 SDK clients each initialise and call `bucket_list` and `object_list` in a loop
- **THEN** no session is dropped, RSS stays below 700 MiB and the fd count returns to baseline afterwards

### Requirement: Call flood
A token SHALL be limited to `MCP_RATE_LIMIT_PER_MIN` calls; the excess MUST be answered cheaply with `rate_limited` and MUST NOT reach a service.

#### Scenario: 5 000 calls in 10 seconds
- **WHEN** one token sends 5 000 calls in 10 seconds
- **THEN** at most the limit are executed, the rest return `rate_limited`, and the server CPU use of the process stays below 150 % of one core

### Requirement: Argument size
The listener MUST reject bodies above 1 MiB with 413 before parsing them, and a tool MUST reject an oversized field with a schema error.

#### Scenario: Huge payloads
- **WHEN** a 50 MiB body, a 10 000-level nested JSON and a 100 000-element array are sent
- **THEN** each is rejected without the process memory growing by more than 50 MiB

### Requirement: Approval flood
The server SHALL cap pending approvals per token and MUST NOT let `*_prepare` calls grow the table or the server's memory without bound.

#### Scenario: 10 000 prepares
- **WHEN** one token calls `bucket_delete_prepare` 10 000 times
- **THEN** at most `MCP_MAX_PENDING_APPROVALS` rows exist for it and the rest fail with `too_many_pending`

### Requirement: Huge bucket listing
Read tools SHALL stay bounded on a bucket with 100 000 keys.

#### Scenario: List and usage
- **WHEN** `object_list` (limit 500), `usage` and `object_delete_prepare` for the whole bucket are called
- **THEN** list answers in under 3 s with at most 500 keys, usage answers in under 10 s, and the delete prepare is refused with `too_many_objects`

### Requirement: Slow MCP client
A client that reads its response very slowly or opens a stream and idles MUST NOT hold resources past the server timeout.

#### Scenario: Idle stream
- **WHEN** 500 connections open a request and send nothing for 60 seconds
- **THEN** they are closed by the server timeout and the fd count returns to baseline

### Requirement: Auth-failure flood
Failed authentication SHALL be answered with 401 or 429 at low cost.

#### Scenario: 20 000 wrong tokens
- **WHEN** 20 000 requests with wrong tokens arrive from one address in 20 seconds
- **THEN** after the lockout limit every request is answered 429 without a token comparison, process CPU stays below 150 % of one core and a valid token from another address still works
