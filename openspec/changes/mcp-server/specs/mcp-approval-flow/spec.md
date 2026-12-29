# Spec Delta

## Purpose
A destructive or exposure-changing action needs a second, separate call that can only redeem an approval created by the first, so a single prompt-injected call can never change anything irreversibly.

## ADDED Requirements

### Requirement: Step one changes nothing
A `*_prepare` tool SHALL NOT modify buckets, objects, service accounts or policies and MUST return an approval id, its expiry and a summary computed on the server from live state.

#### Scenario: Prepare a prefix delete
- **WHEN** `object_delete_prepare` is called for prefix `logs/` holding 12 objects of 3 400 bytes
- **THEN** nothing is deleted and the summary states 12 objects and 3 400 bytes, computed by the server, and lists up to 20 example keys

#### Scenario: Prepare a public switch
- **WHEN** `bucket_set_public_prepare` is called for bucket `media`
- **THEN** the summary names the bucket, states that every object becomes world-readable without authentication and gives an example URL of the form `<public endpoint>/media/<example key>`

### Requirement: Binding
An approval SHALL be bound to the SHA-256 of the canonical payload (tool, bucket, key or prefix, action, new visibility, account scope) together with the token id, and MUST be rejected when any of them differs at execution.

#### Scenario: Changed payload
- **WHEN** `object_delete_execute` is called with an approval created for prefix `logs/` and a different prefix
- **THEN** the call is rejected with `approval_mismatch` and the approval is consumed

#### Scenario: Another token
- **WHEN** an approval created by token `a` is presented by token `b`
- **THEN** the call is rejected with `approval_invalid` and nothing changes

### Requirement: Single use
An approval SHALL be consumed by one atomic statement that deletes it and reports whether a row was deleted, so concurrent executions cannot both succeed.

#### Scenario: Double execute race
- **WHEN** 20 concurrent `bucket_delete_execute` calls present the same approval id
- **THEN** exactly one executes and 19 fail with `approval_invalid`

#### Scenario: Replay
- **WHEN** an executed approval id is presented again
- **THEN** the call fails with `approval_invalid`

### Requirement: Short lifetime
An approval MUST expire after `MCP_APPROVAL_TTL_SEC` (default 300) and expired rows SHALL be purged whenever a new approval is created.

#### Scenario: Expired
- **WHEN** an approval is executed 301 seconds after creation
- **THEN** the call fails with `approval_expired`

### Requirement: Re-validation at execution
The execute step SHALL recompute the summary from live state and MUST reject the call when the affected object count, total bytes or visibility differs from the approved summary.

#### Scenario: State changed
- **WHEN** an object is added under `logs/` between prepare and execute
- **THEN** execution fails with `state_changed` and nothing is deleted

### Requirement: No self-approval inside one call
A tool call SHALL NOT both create and execute an approval, and the approval id MUST be unguessable (at least 128 bits of randomness) and compared in constant time.

#### Scenario: Prepare then execute in one call chain
- **WHEN** a client calls `*_prepare` and reads the id from the result
- **THEN** the id can be redeemed only by a separate `*_execute` call, which is a decision the client must put to a human

### Requirement: Bounded pending approvals
The server SHALL keep at most `MCP_MAX_PENDING_APPROVALS` (default 20) unexpired approvals per token and MUST refuse a further `*_prepare` with `too_many_pending`.

#### Scenario: Flood
- **WHEN** one token calls `bucket_delete_prepare` 100 times
- **THEN** 20 succeed and 80 fail with `too_many_pending`

### Requirement: Approval audit
Creation, execution, rejection and expiry of an approval SHALL each write an audit entry carrying the token id and the approval id prefix (first 8 characters) and never the full id.

#### Scenario: Rejection is recorded
- **WHEN** an execute call is rejected with `approval_mismatch`
- **THEN** an audit entry `MCP_APPROVAL_REJECTED` exists with the reason
