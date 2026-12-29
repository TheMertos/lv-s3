# Tasks

## 1. Foundations
- [ ] 1.1 Add `@modelcontextprotocol/sdk` (latest 1.x) to `backend/package.json` and the lockfile; check type-check memory with zod 4 (no `TS2589`)
- [ ] 1.2 Migration `McpApprovals` (tables `mcp_approvals`, `mcp_secret_claims`, SQLite and Postgres), entities, migration spec
- [ ] 1.3 `McpConfig` parser: tokens (id:class:token, >= 32 chars, URL-safe), ports, caps, read-only, allowed hosts/origins; refuses to start HTTP without a valid token
- [ ] 1.4 Red evidence directory `/root/projects/lv-s3-reports/mcp-server/` (one `red-<area>.txt` per area, saved BEFORE the implementation)

## 2. Approval flow
- [ ] 2.1 RED then `ApprovalService`: create (cap per token, purge expired), consume (atomic, constant-time, token and payload bound), audit events
- [ ] 2.2 RED then re-validation helpers (live summary for bucket delete, object/prefix delete, public switch, inline switch, service account ops)
- [ ] 2.3 RED then secret claims: seal, store, redeem on the admin API with admin JWT, single use, expiry

## 3. Access control
- [ ] 3.1 RED then Bearer authenticator: constant-time over all tokens, identical rejection, class lookup, rotation by `SIGHUP`/`MCP_TOKENS_FILE`
- [ ] 3.2 RED then failed-auth lockout per client address (`TRUST_PROXY`-correct), 429 before token compare
- [ ] 3.3 RED then Host/Origin validation and absence of CORS headers
- [ ] 3.4 RED then per-token rate limiter and body limit (1 MiB) on the HTTP listener
- [ ] 3.5 RED then read-only mode (mutating tools not registered) and class checks

## 4. Tools
- [ ] 4.1 RED then input validation layer (zod strict schemas, name/key normalisation, control and bidi rejection, same key rules as the S3 path)
- [ ] 4.2 RED then read tools: `health`, `status`, `usage`, `audit_list`, `bucket_list`, `bucket_get`, `object_list`, `object_head`, `object_get_text`, `object_get_base64`, `service_account_list`, `policy_list`
- [ ] 4.3 RED then single-step writes: `bucket_create`, `object_put_text`, `object_put_base64`, `object_copy`, `bucket_set_private`, `bucket_set_inline_off`, `presign_get`, `presign_put`
- [ ] 4.4 RED then approval pairs: `bucket_delete`, `object_delete`, `bucket_set_public`, `bucket_set_inline_on`, `service_account_create`, `service_account_delete`, `service_account_set_scope`, `service_account_rotate`
- [ ] 4.5 RED then untrusted envelope and escaped names in every result; safe error mapping with request ids
- [ ] 4.6 RED then audit and metrics for every call (outcome, duration, token id, never token)

## 5. Transports and wiring
- [ ] 5.1 stdio entry `dist/mcp-stdio.js` (Nest application context, no port) and launcher documented
- [ ] 5.2 Streamable HTTP listener (`MCP_HTTP_PORT`), started from `main.ts` only when configured; graceful shutdown with the other servers
- [ ] 5.3 Test: `/mcp` is 404 on the S3 app and the admin app; manifests contain no Ingress route to the MCP port

## 6. Deployment manifests
- [ ] 6.1 `deploy/k8s/corenty/mcp-service.yaml` (ClusterIP only, no Ingress) and `networkpolicy-proposal.yaml` (documented, not applied)
- [ ] 6.2 Harden `deployment.yaml` (automount off, seccomp, no privilege escalation, drop ALL with the documented exceptions, MCP env from a Secret reference) and a manifest test
- [ ] 6.3 `kubectl apply --dry-run=server` of the rendered manifest in namespace corenty (no change to the cluster)

## 7. Docs and version
- [ ] 7.1 `docs/mcp.md` (tools table with class and approval flag, env, access paths: stdio, port-forward, tailnet; alert events; client responsibilities)
- [ ] 7.2 SECURITY.md: assets, actors, trust boundaries, STRIDE table with control and evidence per row, honest remaining risks, no "independent/audited/certified" claims
- [ ] 7.3 README, CHANGELOG 0.4.0, versions 0.4.0 in root, backend and frontend `package.json`, OpenAPI snapshot for the claim route

## 8. SECURITY ACCEPTANCE (gate: every item green, evidence under `/root/projects/lv-s3-reports/security/`)
- [ ] 8.1 Item 1 threat model present and every row has evidence
- [ ] 8.2 Item 2 authn/authz: constant time, identical 401, lockout, Host/Origin, no public route, NetworkPolicy proposal, rotation/revocation documented
- [ ] 8.3 Item 3 least privilege: presign cap, caps per tool, read-only mode, token classes
- [ ] 8.4 Item 4 approvals hardened: binding incl. token id, single use, TTL, re-validation, audit for create/execute/reject/expire
- [ ] 8.5 Item 5 input hardening and untrusted marking, safe errors
- [ ] 8.6 Item 6 secrets: gitleaks on repo and image (or NOT PROVEN with reason), manifest hardening
- [ ] 8.7 Item 7 supply chain: audit with zero high/critical or justified exceptions, licence check, CycloneDX SBOM, base image digest, lockfile integrity, image scan or NOT PROVEN
- [ ] 8.8 Item 8 active tests: fuzzing, auth bypass, SSRF, traversal, injection, replay/forgery, race, exhaustion, prompt-injection drill, each with a result file
- [ ] 8.9 Item 9 observability: audit and metrics asserted, alert events documented
- [ ] 8.10 Item 10 mutation check of every guard, `cmp` equal after restore, zero survivors or documented redundancy
- [ ] 8.11 Item 11 release safety: dry-run manifest, backup, digest pin, rollback line, post-deploy security smoke (only when released)

## 9. Verification
- [ ] 9.1 Full gate: tsc, eslint, unit, e2e (`scripts/dev/gate.sh`), frontend tests unaffected
- [ ] 9.2 Raw JSON-RPC smoke over stdio
- [ ] 9.3 Official MCP TypeScript SDK client smoke over HTTP (list, read, prepare/execute, rejection cases)
- [ ] 9.4 `hermes mcp` style discovery: tool count, schemas, no secret in any schema or result
- [ ] 9.5 `openspec validate mcp-server --strict`
