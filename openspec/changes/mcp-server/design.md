# Design

## Context

lv-s3 is one NestJS process with two Express applications: the S3 port (9000, public through the `cdn` Ingress) and the admin port (9001, ClusterIP only, JWT). State is
SQLite on one RWO volume, so the deployment is single-replica with strategy `Recreate`. The admin controllers already authorise, validate and audit; the services below them
(`BucketsService`, `StorageService`, `ServiceAccountsService`, `IamPolicyService`, `AuditService`) hold the real logic. Service-account secrets are returned only by
`ServiceAccountsService.create`, are stored AES-GCM encrypted and cannot be read back later. The existing Ingress `cdn` routes `<public S3 host>/` to the S3 port only.

The MCP server is a new actor class: an AI agent that can be wrong, can be manipulated through the data it reads, and holds a long-lived token. The design therefore
assumes the agent is *not* trustworthy and makes the server, not the agent, the place where destructive power is limited.

## Goals / Non-Goals

**Goals:** full operating scope for an agent; no single call that deletes or exposes; no path to the public internet; no secret in any MCP result or log; every call attributable;
evidence for every control.
**Non-Goals:** OAuth for MCP clients, per-user tokens, a web UI for approvals (the human decision happens in the agent client), uploads through MCP arguments, fetching URLs,
replacing the admin API.

## Decisions

### Separate listener, not a route on an existing port
The HTTP transport is its own `http.Server` on `MCP_HTTP_PORT`, off by default, bound to `MCP_HTTP_HOST` (default `127.0.0.1`; in the cluster `0.0.0.0` behind a ClusterIP
Service). The public Ingress targets only the S3 port, so `/mcp` cannot be routed by a typo in an Ingress rule; a test also asserts that the S3 and admin apps answer 404 on `/mcp`.
*Alternative considered:* a `/mcp` route on the admin port (less code, one listener). Rejected: the admin port already carries the console and is one `path:` line away from
the public Ingress, and a shared listener shares the failure and rate-limit domain. *Alternative considered:* a sidecar process. Rejected: a second process needs the same
database handle and master key, which widens the secret surface.

### Standalone Nest context for stdio, in-process for HTTP
`dist/mcp-stdio.js` creates an application context (`NestFactory.createApplicationContext`) without opening any port and serves stdio; it runs migrations like the main process.
The HTTP listener is created inside the main process so it shares the service instances and the rate-limit store. *Alternative considered:* HTTP only, stdio via a local
bridge. Rejected: the owner asked for stdio as the local path and a bridge adds a hop and a token on disk.

### Tool classes and the approval-gated set
Classes: `read` (health, status, usage, audit, lists, heads, text/base64 reads, presign is **not** read), `write` (read + bucket create private, put, copy, presign, make private,
inline off), `admin` (write + every `*_prepare` / `*_execute`). `MCP_READ_ONLY=true` removes every mutating tool from the registry (not just refuses), so a model cannot be talked
into calling something that is not there. *Alternative considered:* one class and approvals only. Rejected: a read-only token for dashboards is cheap and removes most of the risk.

### Approvals stored in the database, bound to payload and token
Table `mcp_approvals(id_hash, token_id, tool, payload_hash, summary_json, created_at, expires_at)`. The id is 32 random bytes (base64url) given to the client; the table
stores only `SHA-256(id)`, so a database read does not yield a redeemable id, and lookup compares the hash in constant time after fetching by hash. Consumption is a single
`DELETE FROM mcp_approvals WHERE id_hash = ? AND token_id = ? AND expires_at > ?` whose affected-row count decides success (read-and-delete in one statement, so a race has one
winner on SQLite and Postgres). The payload hash covers the canonical JSON of `{tool, bucket, key|prefix, action, visibility, scope}`; the token id is a separate column so a
mismatch is reported as `approval_invalid`, a payload mismatch as `approval_mismatch`. *Alternative considered:* in-memory Map (the pattern some sibling services use).
Rejected by the owner and by the restart case: a pending approval would vanish or, worse, survive in a form a restart cannot purge. *Alternative considered:* signed
stateless approval tokens (HMAC over the payload). Rejected: cannot be made single-use without server state, and a leaked token would stay valid until expiry.

### Re-validation at execution
Execute recomputes the live summary (object count, total bytes, visibility, account scope) and compares it with the approved one; any difference is `state_changed` and the
approval is already consumed, so the agent has to prepare again and the human sees the new numbers. *Alternative considered:* trust the summary from step one. Rejected: a
time-of-check/time-of-use gap of five minutes is long enough for another writer to change what "delete `logs/`" means.

### Prefix delete is bounded
`object_delete_prepare` for a prefix lists at most `MCP_MAX_DELETE_OBJECTS` (default 1000) keys; larger sets are refused with `too_many_objects` and the summary says to narrow the
prefix. This keeps the summary computable in bounded time and the blast radius of one approval small. *Alternative considered:* unlimited prefix delete. Rejected: the
approval would cover a number nobody reads.

### Service-account secrets through a one-time claim, never through MCP
`service_account_create_execute` creates the account through `ServiceAccountsService.create`, then seals the returned secret with AES-256-GCM under a key derived from
`MASTER_ENCRYPTION_KEY` with a distinct label and stores it in `mcp_secret_claims(id_hash, ciphertext, access_key, expires_at)` (TTL 10 min). The MCP result is
`{ accessKey, label, scope, claim: { id, redeemAt: "<admin>/service-accounts/claims/<id>/redeem", expiresAt } }`. The claim id alone is not the secret, and redeeming it needs an
**admin JWT** (a human logged into the console); redemption is `DELETE ... WHERE` as above and returns the secret once. *Alternatives considered:* (a) return the secret in the
MCP result: rejected, it lands in model context, logs and transcripts; (b) never create accounts through MCP: rejected by the owner (scope = everything); (c) use SecretFabric or
Ember directly from lv-s3: rejected, it adds an outbound dependency and a credential to a storage server that should have none. The claim id is visible to the agent, so the
protection is the JWT requirement, not the secrecy of the id.

### Key rotation
Rotation creates a new account with the same scope and policies (through the same prepare/execute pair and claim) and disables the old one only on a second approved
`service_account_delete`; there is no in-place secret change because SigV4 verification needs the old secret to stay valid until clients move. *Alternative considered:* in-place
secret replacement. Rejected: it breaks every client at once and cannot be rolled back.

### Presign
`presign_get` / `presign_put` need an existing service account id; the server decrypts that account's secret in memory (same `decryptSecret` as SigV4) and signs, never
returning the secret. The TTL cap is `MCP_PRESIGN_MAX_SEC` (default 3600) regardless of `S3_PRESIGN_MAX_EXPIRES_SEC`. The URL host comes from `MCP_PUBLIC_S3_URL`, not from tool input.
*Alternative considered:* a dedicated MCP signing identity. Rejected: it would be a second privileged credential; an existing account keeps its bucket and IAM limits.

### Authentication
`MCP_TOKENS="id:class:token;id2:class:token2"` (token at least 32 characters, characters limited to URL-safe). Each presented token is compared against *every* configured token
with `crypto.timingSafeEqual` over SHA-256 digests (fixed length, no early exit), so timing does not reveal the length or a matching prefix. A single static 401 body is used for
every failure. Failed attempts are counted per client address with the shared counter store; the lockout answers 429 before comparing. Rotation = add the new token, `SIGHUP`
(re-reads the env var via a small file reload when `MCP_TOKENS_FILE` is set), remove the old one. A pod cannot change its own environment, so on Kubernetes rotation is a
rolling restart of the Secret-backed variable; this is documented rather than hidden. *Alternative considered:* JWT tokens signed by the admin secret. Rejected: couples MCP
access to the admin signing key and has no revocation without a list anyway.

### Host and Origin checks
Streamable HTTP is a browser-reachable protocol, so a malicious web page could rebind a name to the MCP address. The listener rejects unknown `Host` and, when present,
unknown `Origin`, before authentication, and sends no CORS headers. *Alternative considered:* rely on the Bearer token. Rejected: rebinding cannot read the token, but the
check is a one-line, testable second net.

### Untrusted-content envelope
Object content and listings are returned as structured JSON with `untrusted: true`; free-text summaries (which the human reads) are built from counts and escaped names only.
This does not stop a model from obeying text it reads: it only gives the client a reliable marker. The real control is that no instruction in data can run a destructive
action without a separate `*_execute` call that the client must put to a human. What the server cannot do, and the agent client must: show the approval summary to the human and
only call `*_execute` after a human yes. This is stated in SECURITY.md and docs/mcp.md.
*Alternative considered:* a server-side human approval channel (push notification, console button). Rejected for 0.4.0 as scope creep; it is the natural next step and is listed.

### Audit and metrics reuse
Audit rows use `AuditService.record` with `actorType: 'mcp'`; metrics go through `MetricsRegistry`. No new store.

### Manifest hardening
The pod gets `automountServiceAccountToken: false`, `seccompProfile: RuntimeDefault`, `allowPrivilegeEscalation: false` and `capabilities.drop: [ALL]` (the entrypoint needs
`CHOWN`, `SETUID`, `SETGID` to chown the volume and `gosu` to the app user; these three are added back and listed as the documented exception until the volume ownership is
fixed by an `fsGroup`). `readOnlyRootFilesystem` is tested and adopted only if the application runs with `/data` and `/tmp` writable; otherwise listed as an exception.

## Risks / Trade-offs

- A prompt-injected agent that holds an `admin` token can still call `*_prepare`; it cannot execute without a second call. If the client auto-approves, the two steps give no protection. Mitigation: use `write` tokens for autonomous agents and keep `admin` tokens for supervised sessions; documented.
- A leaked token is usable until rotated; mitigated by network confinement (tailnet only), lockout and classes, not eliminated.
- A claim id visible to the agent is useless without an admin JWT, but an agent that also holds the admin password could redeem it; the agent must never be given console credentials.
- SQLite single-writer: approval and audit writes add load; approvals are tiny and capped per token.
- `SIGHUP` reload does not exist on Kubernetes env vars; rotation there is a rolling restart (about a minute of downtime with `Recreate`).
- The sealed-read path decrypts content into agent context; it is off by default.
