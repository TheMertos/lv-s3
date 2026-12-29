# Spec Delta

## Purpose
Every action an agent takes through MCP is attributable, countable and alertable.

## ADDED Requirements

### Requirement: Structured audit of every call
Every tool call SHALL write one audit entry with `actorType: mcp`, `actorName` set to the token id, the tool, the bucket, the outcome (`ok`, `denied`, `invalid`, `error`, `rate_limited`), the duration in milliseconds and the request id, and MUST NOT contain the token, a secret or object content.

#### Scenario: Successful read
- **WHEN** `object_head` succeeds
- **THEN** an audit row `MCP_TOOL_CALL` exists with outcome `ok` and the token id

#### Scenario: Denied call
- **WHEN** a `read` token calls a write tool
- **THEN** an audit row with outcome `denied` exists

### Requirement: Metrics
The server SHALL export counters `lvs3_mcp_calls_total{tool,outcome}`, `lvs3_mcp_auth_failures_total`, `lvs3_mcp_approvals_total{event}` and `lvs3_mcp_rate_limited_total` on the existing `/metrics` endpoint, with no token id or bucket name as label.

#### Scenario: Counter after denial
- **WHEN** a call is denied
- **THEN** `lvs3_mcp_calls_total{tool="object_put_text",outcome="denied"}` increases by one

### Requirement: Documented alert events
`docs/mcp.md` SHALL list the events an operator should alert on: auth-failure lockout, approval mismatch, approval executed outside business hours, claim redemption, `MCP_READ_ONLY` change, token rotation.

#### Scenario: Doc check
- **WHEN** the docs test runs
- **THEN** each event named in the code's alert list appears in `docs/mcp.md`
