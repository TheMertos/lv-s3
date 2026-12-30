# MCP server (0.4.0)

lv-s3 can be operated by an AI agent through the [Model Context Protocol](https://modelcontextprotocol.io). The MCP layer is a thin protocol shell: every tool calls the same internal services the admin API calls (bucket, storage, IAM, audit, health), so there is no second path to storage, the database or the key material, no shell, no raw filesystem access and no SQL.

Read `SECURITY.md` ("AI-operated administration") before you enable it. The short version: **an agent that reads attacker-controlled text can be talked into calling tools.** The server limits what a call can do; it cannot make the agent honest. Anything destructive or exposing is therefore a two-step action whose second step needs an approval id that is only handed out by the first step, and the agent is told to show the first step's summary to a human.

## Transports

| Transport | Start | Access control |
| --- | --- | --- |
| stdio | `node dist/mcp-stdio.js` (one process per client, no listening port) | The process boundary: whoever can start it can already read the database and the storage root. The caller class is `MCP_STDIO_CLASS` (`read`, `write` or `admin`; default `write`). stdout carries the protocol only; logs go to stderr. |
| Streamable HTTP | set `MCP_HTTP_PORT` on the main process; `POST /mcp` on that separate port (default host `127.0.0.1`) | Bearer token, Host and Origin allow-lists, lockout, rate limit. **Never routed by the public ingress.** |

The HTTP listener does not exist unless `MCP_HTTP_PORT` is set. If it is set without a valid token the process **refuses to start**. The listener is stateless (one request, one server object), has no sessions, no SSE stream and no GET/DELETE.

### Tokens

`MCP_TOKENS` is `id:class:token;id:class:token`, or `MCP_TOKENS_FILE` points at a file with one `id:class:token` per line (`#` comments allowed; use a mounted Secret). Never both.

- `id` is a label that appears in the audit log (actor `mcp`, name = id). The token itself is never logged, audited or returned.
- `class` is `read`, `write` or `admin` (each includes the one before).
- A token is at least 32 characters; generate one with `openssl rand -base64 36`.
- Comparison is constant time over a fixed-size digest; every bad credential gets the same `401` body and headers.
- **Rotation and revocation without a restart:** with `MCP_TOKENS_FILE` the file is re-read every 15 seconds and on `SIGHUP`. A valid file replaces the whole set (remove a line to revoke), an empty file revokes everything, an invalid file changes nothing and logs a fixed message.
- After `MCP_AUTH_FAIL_LIMIT` (10) failures from one address within `MCP_AUTH_FAIL_WINDOW_SEC` (300 s) the address gets `429` for the rest of the window, also with a valid token, and the token is not compared. The address is the socket address; set `MCP_TRUST_PROXY` (hop count) only if a proxy that you control appends to `X-Forwarded-For` in front of the listener. It is deliberately separate from `TRUST_PROXY`.

### Host and Origin

`Host` must be one of `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` or an entry of `MCP_ALLOWED_HOSTS`; a duplicated `Host` header is refused. A request with an `Origin` header must match `MCP_ALLOWED_ORIGINS` exactly. No CORS header is ever sent. This is the defence against DNS rebinding from a browser.

## Reaching it over the tailnet (no public route)

The public ingress only routes the S3 port. The MCP port is a separate listener and `deploy/k8s/corenty-mcp/` adds only a **ClusterIP** Service `lvs3-mcp` (port 9100). Reach it from a machine on your tailnet with a port-forward through a host that can run `kubectl`:

```sh
kubectl -n corenty port-forward svc/lvs3-mcp 9100:9100
# client URL: http://127.0.0.1:9100/mcp   (Authorization: Bearer <token>)
```

Create the token Secret by hand first (`lvs3-mcp-tokens`, key `tokens`; it is not in this repository), then `kubectl apply -k deploy/k8s/corenty-mcp`. `deploy/k8s/corenty-mcp/networkpolicy.yaml` is a proposal for clusters that enforce NetworkPolicy; it is not applied by the deploy script. The test `backend/test/mcp-no-public-route.e2e-spec.ts` proves that `/mcp` is never served on the S3 or the admin port, and `scripts/security/manifest-check.py` checks that no Ingress, NodePort or LoadBalancer references the MCP port.

## Tools (36)

Classes: **read** (12), **write** (8: single step, audited, size-bounded), **admin** (16: eight `_prepare` / `_execute` pairs).

| Tool | Class | Notes |
| --- | --- | --- |
| `health`, `status`, `usage`, `audit_list` | read | Readiness, server version and MCP mode, counts (bounded scan), audit log (paginated, newest first) |
| `bucket_list`, `bucket_get` | read | Visibility flags |
| `object_list`, `object_head` | read | At most 500 keys per call; names are escaped and marked untrusted |
| `object_get_text`, `object_get_base64` | read | At most 1 MiB text / 256 KiB binary; **sealed (encrypt-at-rest) buckets are refused** unless `MCP_ALLOW_SEALED_READ=true` (then only through the same decrypt path as the admin download) |
| `service_account_list`, `policy_list` | read | Never any secret |
| `bucket_create` | write | Always **private** |
| `object_put_text`, `object_put_base64`, `object_copy` | write | At most 256 KiB per put (`MCP_PUT_MAX_BYTES`); same upload validation as the admin console; large uploads go through a presigned URL, never through tool arguments |
| `bucket_set_private`, `bucket_set_inline_off` | write | Reducing exposure needs no approval |
| `presign_get`, `presign_put` | write | Needs a service account (its scope bounds the link); lifetime at most `MCP_PRESIGN_MAX_SEC` (1 h); the secret key never leaves the server |
| `bucket_delete_prepare` / `_execute` | admin | Summary: object count and bytes |
| `object_delete_prepare` / `_execute` | admin | One key or one prefix (at most 1000 objects; an empty prefix is refused) |
| `bucket_set_public_prepare` / `_execute` | admin | Summary names the bucket and an example world-readable URL |
| `bucket_set_inline_on_prepare` / `_execute` | admin | Allows HTML/SVG/XML inline for one bucket |
| `service_account_create_prepare` / `_execute` | admin | **No secret in the result**, see Claims |
| `service_account_delete_prepare` / `_execute` | admin | |
| `service_account_set_scope_prepare` / `_execute` | admin | Permissions of an account |
| `service_account_rotate_prepare` / `_execute` | admin | New secret through a claim |

`MCP_READ_ONLY=true` registers only the 12 read tools, whatever the token class.

## Two-step approvals

1. `<action>_prepare` changes nothing. It returns `approvalId`, `expiresAt`, a structured `summary` (what would be deleted: object count and bytes; what would become world-readable: bucket and example URL) and a `humanSummary` that **the agent must show to a person**.
2. `<action>_execute` takes the same fields plus `approvalId` and acts only if the approval matches.

The approval is stored hashed in the database, bound to the token id and to a hash of the exact payload (bucket, key or prefix, action, new visibility, account scope), expires after `MCP_APPROVAL_TTL_SEC` (300 s), and is deleted in the same transaction that reads it, so it can be used once even under parallel requests. A different token, a changed field or an expired id is refused, and a refused attempt burns the approval. The live state is re-validated at execute time (a bucket that disappeared is an error, not a silent success), and at most `MCP_MAX_PENDING_APPROVALS` (20) approvals per token can be pending.

There is no tool that approves. The id appears only in the result of a prepare call; a human who wants to stop the action simply says no.

## Claims: how a service-account secret reaches a human

`service_account_create_execute` and `service_account_rotate_execute` return the access key id and a **claim** (`claim.id`, `claim.redeemPath`, expiry), never the secret. The secret is stored encrypted for `MCP_CLAIM_TTL_SEC` (600 s). A human logged in to the admin API redeems it once:

```sh
curl -X POST -H "Authorization: Bearer <admin JWT>" https://<admin host>/service-accounts/claims/<claim id>/redeem
```

The second redeem is `404`. The secret never appears in an MCP result, the audit log, metrics or the process log (the e2e test `mcp-http.e2e-spec.ts` asserts this over the wire and in the audit rows).

## Audit and metrics

Every call writes an audit row (`MCP_TOOL_CALL`, actor type `mcp`, actor name = token id, tool name, outcome, duration, request id; never the arguments, never a token). Approvals write `MCP_APPROVAL_CREATED`, `_EXECUTED`, `_REJECTED` and `_EXPIRED`; a lockout writes one `MCP_AUTH_LOCKOUT` row. `/metrics` on the admin port exposes `lvs3_mcp_calls_total{tool,outcome}`, `lvs3_mcp_approvals_total{event}`, `lvs3_mcp_auth_failures_total`, `lvs3_mcp_lockouts_total` and `lvs3_mcp_rate_limited_total`; labels are fixed sets, never token ids or bucket names. Suggested alerts: any `MCP_AUTH_LOCKOUT`, a rising `rejected` approval count, and `denied` outcomes from a token that should never reach that tool.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `MCP_HTTP_PORT` | unset (off) | Enables the HTTP listener; requires a token source |
| `MCP_HTTP_HOST` | `127.0.0.1` | Bind address (the pod overlay sets `0.0.0.0`) |
| `MCP_TOKENS` / `MCP_TOKENS_FILE` | none | Token source (one of them) |
| `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS` | none | Extra Host values, allowed Origins |
| `MCP_STDIO_CLASS` | `write` | Class of the stdio caller |
| `MCP_READ_ONLY` | `false` | Register read tools only |
| `MCP_ALLOW_SEALED_READ` | `false` | Allow reads from encrypt-at-rest buckets |
| `MCP_APPROVAL_TTL_SEC` / `MCP_MAX_PENDING_APPROVALS` / `MCP_MAX_DELETE_OBJECTS` | 300 / 20 / 1000 | Approval bounds |
| `MCP_PUT_MAX_BYTES` / `MCP_TEXT_READ_MAX_BYTES` / `MCP_BASE64_READ_MAX_BYTES` / `MCP_LIST_MAX_KEYS` | 256 KiB / 1 MiB / 256 KiB / 500 | Size bounds |
| `MCP_PRESIGN_MAX_SEC` | 3600 | Longest presigned link |
| `MCP_RATE_LIMIT_PER_MIN` | 120 | Calls per token per minute |
| `MCP_AUTH_FAIL_LIMIT` / `MCP_AUTH_FAIL_WINDOW_SEC` | 10 / 300 | Lockout |
| `MCP_BODY_MAX_BYTES` | 1 MiB | HTTP body limit |
| `MCP_CLAIM_TTL_SEC` | 600 | Life of a secret claim |
| `MCP_TRUST_PROXY` | 0 | Trusted proxy hops for the MCP listener only |
| `MCP_PUBLIC_S3_URL` | none | Base URL used in "becomes world-readable" examples |

## Client setup examples

Hermes (stdio, inside the container or host that has the build): `hermes mcp add lv-s3 --command /path/to/launcher` where the launcher runs `node dist/mcp-stdio.js` with the service environment. Any client that supports Streamable HTTP can use `http://127.0.0.1:9100/mcp` with `Authorization: Bearer <token>` after the port-forward above.

## Tests you can run

`scripts/dev/mcp-stdio-smoke.py` (raw JSON-RPC over stdio), `scripts/dev/mcp-http-smoke.sh` (real process, official SDK client, 401/403 checks, SIGTERM drain) and `scripts/dev/gate.sh` (typecheck, lint, unit, e2e). Guard mutation checks: `python3 scripts/security/mutation-check.py`.
