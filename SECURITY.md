# Security Policy

Please **do not** open a public GitHub issue for vulnerabilities.

Report privately via [GitHub security advisories](https://github.com/TheMertos/lv-s3/security/advisories/new) on this repository.

## Security-relevant behaviour (0.3.0)

What an operator should know; details in `docs/object-serving.md` and `CHANGELOG.md`.

- **Presigned URLs live for their signed `X-Amz-Expires`** (default cap 7 days, `S3_PRESIGN_MAX_EXPIRES_SEC`). Before 0.3.0 they silently died after 15 minutes. A leaked link is therefore usable for as long as it was signed for: sign short links for sensitive objects, and rotate the service account to revoke every link it signed. Header-signed requests keep the 15 minute clock-skew window (`S3_SIGV4_MAX_SKEW_SEC`); a link dated in the future beyond that is still refused. The clock-skew message does not reveal whether a key exists.
- **Uploads are verified before they become visible.** Every body (also `aws-chunked`) goes to a temporary file and is published only after `Content-MD5`, `x-amz-checksum-*` and the payload hash matched; a failed upload leaves an existing object untouched. Chunk and trailer signatures of streaming uploads are verified.
- **Authorisation of bulk and copy operations.** `DeleteObjects` is authorised per key (a prefix-scoped service account cannot delete outside its prefix and learns nothing about other buckets). `CopyObject` and `UploadPartCopy` need read permission on the source as well as write permission on the destination.
- **Active content is never shown inline by default.** HTML, SVG and XML objects are served as a download with `Content-Security-Policy: sandbox` and `nosniff`, also from the admin download. The per-bucket switch `allowActiveContentInline` lifts this for one bucket; use it only for a bucket served from an origin without cookies or credentials.
- **Object keys are decoded exactly once** and may not contain dot segments, NUL, backslash or exceed 1024 bytes. The server's own temporary files (`.<name>.lv-s3-<purpose>-<32 hex>.tmp`) are not objects: they are never listed, read, copied or accepted as a key.
- **Encrypt-at-rest.** Objects are sealed with AES-256-CTR and an HMAC. Format 2 (`AT_REST_FORMAT_VERSION=2`, opt-in) authenticates every 64 KiB chunk and the chunk table, so a ranged read verifies only what it returns. Format 1 stays readable. Encrypted buckets cannot be made public.
- **Errors and logs carry no internals.** The S3 port answers S3 XML errors only (no stack traces, paths or SQL). The access log contains method, path without the query string, status, size, client IP and a server-generated request id: never the `Authorization` header or a signature. A full disk is a retryable `503` with a fixed message.
- **Client IP** for rate limiting and lockout is the one Express derives from `TRUST_PROXY` (number of trusted hops), never the left-most `X-Forwarded-For` value, which a client can forge.

Not provided: bucket policies and ACLs, tagging, object lock, replication and `ListObjectVersions` are answered `501 NotImplemented`; `GetBucketVersioning` answers "not enabled"; Signature Version 2 is refused (`403`). Requests with **SSE-C** headers (`x-amz-server-side-encryption-customer-*`, also the copy-source variants) are refused with `501`, never stored without the protection the client asked for; plain `x-amz-server-side-encryption` and `x-amz-storage-class` are ignored without echo (encryption is the per-bucket `encryptAtRest` flag). See `openspec/changes/release-0-3-0/specs/scope-and-non-goals/spec.md`.


## AI-operated administration (MCP, 0.4.0)

lv-s3 0.4.0 can be operated by an AI agent through an MCP server (`docs/mcp.md`). It is off unless `MCP_HTTP_PORT` is set (HTTP) or the stdio entry is started by someone who can already read the database.

**What the testing is.** All tests, fuzzing, mutation checks and load runs described here were written and run by the project itself, on the project's own machines. None of it is independent, externally audited, penetration-tested or certified, and a clean result is evidence that the listed attacks failed, not proof that none exists. Evidence files are in `docs/security-evidence/`.

### Assets, actors and boundaries

- **Assets:** object data (including sealed objects), the master encryption key and service-account secrets, admin JWTs, MCP tokens, the audit log, the approval table.
- **Actors:** human admin; AI agent (honest); AI agent that read attacker-controlled text (prompt-injected); anonymous internet; holder of a stolen MCP token; compromised neighbour pod in the cluster.
- **Trust boundaries:** (1) public ingress to the S3 port, (2) tailnet or port-forward to the MCP port, (3) MCP tool layer to the internal services, (4) services to the data volume and the database. The MCP port is not on boundary 1.

### The honest limit: prompt injection

An object name, an object body, a bucket label or an audit entry can contain text written by an attacker, and the agent reads it. We cannot stop an agent from being persuaded. What we do instead:

1. Everything that comes from stored data is returned inside an `untrusted` envelope with control, bidi and zero-width characters escaped, and the server instructions tell the agent so.
2. A destructive or exposure-changing action cannot be completed by one call. `_prepare` changes nothing and returns a human-readable summary; `_execute` needs the single-use, short-lived approval id bound to the token and to the exact payload.
3. The token class decides what a stolen or persuaded agent can reach at all. Use `read` tokens by default, `write` only where the agent must put or copy objects, `admin` only for a session where a person watches.
4. Every call is audited and rate limited.

What this does **not** give you: the server cannot know that a human read the summary. An agent that is fully compromised can show a false summary, or ask a person to approve something misleading, and `_execute` will accept the id because the call is well-formed. A `write` token can still overwrite or copy objects inside the buckets it can see, create private buckets, make links with `presign_*` for service accounts that exist, and read any non-sealed object into the agent's context, which a persuaded agent could then repeat to an attacker through whatever other tools it has. Treat the agent's other tools as part of the exposure. The drill that shows the intended behaviour is the "prompt-injection drill" in `backend/test/mcp-http.e2e-spec.ts` and `backend/src/modules/mcp/tools-approval.spec.ts`.

### Threat table (STRIDE)

Every row names the control and a test or evidence file in this repository.

| # | Threat | Actor | Control | Evidence |
| --- | --- | --- | --- | --- |
| S1 | Calling MCP without a valid token | anonymous | Bearer token, constant-time compare, one identical 401 for every bad credential, query-string and duplicate-header tokens refused | `backend/src/modules/mcp/token-auth.spec.ts`, `backend/src/modules/mcp/http-listener.spec.ts` |
| S2 | Guessing a token | anonymous | at least 32 characters, per-address lockout with 429 and no comparison while locked, one audit row per lockout | `backend/src/modules/mcp/auth-lockout.spec.ts`, `backend/src/modules/mcp/http-listener.spec.ts` |
| S3 | Browser page reaches the listener (DNS rebinding) | anonymous web page | Host allow-list (duplicate Host refused), Origin allow-list, no CORS headers | `backend/src/modules/mcp/host-origin.spec.ts`, `backend/src/modules/mcp/http-listener.spec.ts` |
| S4 | Forged client address to escape the lockout | stolen token holder | socket address by default; separate `MCP_TRUST_PROXY` | `backend/src/modules/mcp/http-listener.spec.ts`, `backend/src/modules/mcp/mcp-config.spec.ts` |
| S5 | Unknown or malformed caller class treated as allowed | any | fail-closed class check (found by the active auth-bypass test) | `backend/src/modules/mcp/tool-registry.spec.ts`, `docs/security-evidence/active-auth-bypass.txt` |
| T1 | Destructive call by a persuaded agent | prompt-injected agent | two-step approvals bound to token id and payload hash, single use, 5 minute TTL, live re-validation, pending cap | `backend/src/modules/mcp/approval.service.spec.ts`, `backend/src/modules/mcp/tools-approval.spec.ts`, `docs/security-evidence/active-replay-forgery.txt` |
| T2 | Replay or double execution of one approval | stolen token holder, agent | atomic delete-on-read | `backend/src/modules/mcp/approval.service.spec.ts`, `docs/security-evidence/active-race.txt` |
| T3 | Path traversal or reserved names through bucket, key or prefix | agent | one validator for every tool, reserved sidecar names refused | `backend/src/modules/mcp/validate.spec.ts`, `docs/security-evidence/active-traversal.txt` |
| T4 | Large or hostile inputs, injection through names and content | agent | strict schemas (unknown properties refused), size caps, no raw query or command surface | `docs/security-evidence/active-fuzz.txt`, `backend/test/mcp-security-active.e2e-spec.ts` |
| T5 | Server-side request forgery through a tool | agent | no tool takes a URL, host or address; presign makes no network call | `docs/security-evidence/active-ssrf.txt` |
| R1 | Denying an action | any | audit row per call (actor `mcp`, token id, tool, outcome, request id) and per approval event; no arguments and no token in rows | `backend/src/modules/mcp/tool-registry.spec.ts`, `backend/test/mcp-http.e2e-spec.ts` |
| I1 | Service-account secret leaks through MCP | agent, log reader | secret only through a one-time claim redeemed with an admin JWT; never in results, audit, metrics or logs | `backend/test/mcp-http.e2e-spec.ts`, `backend/src/modules/service-accounts/claims.service.spec.ts` |
| I2 | Reading sealed (encrypted) objects | agent | refused unless `MCP_ALLOW_SEALED_READ`; then the admin decrypt path only | `backend/src/modules/mcp/tools-read.spec.ts` |
| I3 | Stored text steers the agent | prompt-injected agent | untrusted envelope and escaping, server instructions, approval summary for actions | `backend/src/modules/mcp/tools-read.spec.ts`, `backend/test/mcp-http.e2e-spec.ts` |
| I4 | MCP reachable from the internet | anonymous | separate listener, ClusterIP Service only, no ingress route | `backend/test/mcp-no-public-route.e2e-spec.ts`, `docs/security-evidence/manifest-check.txt` |
| D1 | Flooding the listener or the tool layer | anonymous, agent | body limit, header and request timeouts, connection cap, per-token rate limit, bounded lockout table, bounded pending approvals | `backend/src/modules/mcp/http-listener.spec.ts`, `docs/security-evidence/active-exhaustion.txt` |
| E1 | Token of a lower class calls an admin tool | stolen token holder | class check before validation and before the handler, tool list per class | `backend/src/modules/mcp/tool-registry.spec.ts`, `docs/security-evidence/active-auth-bypass.txt` |
| E2 | Compromised neighbour pod calls the listener | compromised pod | token required; NetworkPolicy proposal restricts the port to labelled clients (not applied by the deploy script); pod has no service-account token | `deploy/k8s/corenty-mcp/networkpolicy.yaml`, `docs/security-evidence/manifest-check.txt` |
| E3 | Token rotation or revocation needs a restart | operator | token file reloaded every 15 s and on SIGHUP; fail closed when empty | `backend/src/modules/mcp/token-reload.spec.ts` |

### Guard mutation checks

Each guard above was switched off once in the source, a named test had to fail, and the file was restored byte for byte. The result is `docs/security-evidence/mutations-final.txt`. A mutation that no test caught is listed there with the reason another layer covers it; none was "fixed" with a test that cannot fail.

### Supply chain

`npm audit --omit=dev` after `npm audit fix` (lockfile changes only): frontend 0 vulnerabilities; backend 11 high or critical remain (`docs/security-evidence/npm-audit-backend-prod.json`). They are in `@nestjs/platform-express` (body-parser, multer), `@nestjs/swagger` (js-yaml, lodash) and the install-time chain of `sqlite3` (node-gyp, tar, cacache, make-fetch-happen). The install-time chain is not loaded at run time; the others need a NestJS major upgrade that is not part of 0.4.0. The MCP listener's own body limit is a number, so the body-parser limit advisory does not apply to it; multer is used only by the authenticated admin upload. This is an exception to be reviewed or closed by the next release or 2027-03-31, whichever comes first. Licences: no strong copyleft among 454 production components (4 packages lack a licence field in the lockfile, see `docs/security-evidence/licences-backend.txt`). A CycloneDX SBOM is `docs/security-evidence/sbom-backend.cdx.json`. The secret scan of the repository history is `docs/security-evidence/gitleaks-repo-history.txt`. An image scan was not run for this version: not proven.

### Pod hardening

`deploy/k8s/corenty/deployment.yaml` sets `seccompProfile: RuntimeDefault`, `allowPrivilegeEscalation: false`, drops all capabilities and adds back exactly five (CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID), mounts no service-account token, sets CPU and memory limits and has no hostPath. **Exceptions, with the reason:** `runAsNonRoot` is not set because the image starts as root so the entrypoint can chown the data volume before dropping to an unprivileged user; the root filesystem stays writable.
