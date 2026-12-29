# Proposal

## Why

The owner wants an AI agent to operate lv-s3 (buckets, objects, service accounts, presigned links, usage and audit) without a browser. A Model Context Protocol (MCP)
server is the standard way to give an agent that surface. An agent that can delete buckets and make data world-readable is also a new, high-impact actor, so the
surface must be built so that a prompt-injected or mistaken agent cannot cause an irreversible or exposing change in one step, and so that the whole thing cannot be
reached from the public internet.

## What Changes

- New module `mcp` (backend) exposing 36 tools over two transports: **stdio** (`node dist/mcp-stdio.js`, no listening port) and **Streamable HTTP** on a **separate
  listener** (`MCP_HTTP_PORT`, off by default, bound to `MCP_HTTP_HOST`, default `127.0.0.1`), protected by a Bearer token.
- The tools call the same internal services the admin API uses (`BucketsService`, `StorageService`, `ServiceAccountsService`, `IamPolicyService`, `AuditService`,
  `HealthService`). No shell, no raw filesystem access, no SQL, no tool fetches a URL.
- **Every destructive or exposure-changing action is a two-step pair** (`*_prepare` changes nothing and returns a single-use approval id with a server-computed
  summary; `*_execute` executes only that approval). Approvals live in the database (`mcp_approvals`), are bound to a hash of the exact payload, the token id and the
  tool, expire after 5 minutes, are consumed with one atomic `DELETE ... RETURNING`-style statement and are re-validated against live state at execution.
- Service-account **secrets are never returned through MCP**. They are sealed into a one-time claim (`mcp_secret_claims`) that a human redeems on the admin API.
- Security controls: constant-time Bearer compare with per-token id, token classes (`read`, `write`, `admin`), rotation by a second token (`MCP_TOKEN_NEXT`) and
  revocation by removing a token (documented rolling restart), failed-auth lockout per client IP, Host/Origin validation, per-token rate limit, size and page caps,
  global `MCP_READ_ONLY`, untrusted-data marking of object names and content, structured audit (`actor: mcp`, token id) and Prometheus counters.
- Security acceptance gate (items 1-11 of the owner requirement) with evidence files, mutation checks of every guard, active tests (fuzzing, auth bypass, SSRF,
  traversal, injection, replay, race, exhaustion, prompt-injection drill), SBOM, dependency audit and secret scanning.
- Deployment: ClusterIP Service for the MCP port, **no Ingress route**, a NetworkPolicy proposal in docs, hardened pod security context in the manifest.
- Version 0.4.0 (additive: one new table pair, new env variables, no change to the S3 or admin API contract).

## Capabilities

### New Capabilities
- `mcp-tool-surface`: which tools exist, their scopes, schemas, bounds and which of them are approval-gated.
- `mcp-approval-flow`: the two-step approval pair, its binding, storage, expiry, single use and re-validation.
- `mcp-access-control`: transports, Bearer authentication, token classes, rotation, lockout, Host/Origin checks, read-only mode and network exposure.
- `mcp-data-safety`: input hardening, untrusted-content marking, secret handling, bounded reads and no-SSRF.
- `mcp-observability`: audit trail, metrics and alert-worthy events of the MCP surface.
- `mcp-security-acceptance`: the evidence a release must carry before it ships.

### Modified Capabilities

## Impact

- New: `backend/src/modules/mcp/*`, `backend/src/mcp-stdio.ts`, migration `McpApprovals`, entities `McpApprovalEntity` and `McpSecretClaimEntity`, admin route
  `POST /service-accounts/claims/:id/redeem`, `docs/mcp.md`, `scripts/security/*`, `deploy/k8s/corenty/mcp-service.yaml`, `deploy/k8s/corenty/networkpolicy-proposal.yaml`.
- Changed: `main.ts` (optional MCP listener), `admin-app.module.ts`, `deployment.yaml` (security context, MCP env, token Secret reference), SECURITY.md, README, CHANGELOG,
  versions to 0.4.0.
- New runtime dependency: `@modelcontextprotocol/sdk` (zod is already a dependency).
- Out of scope: OAuth for MCP clients, multi-tenant tokens, remote object fetch by URL, large uploads through MCP arguments, any public route.
