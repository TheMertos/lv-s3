# Tasks

## 1. Safety and harness
- [x] 1.1 Read live limits and PVC size with `kubectl get` (read only) and record them in `reports/load/live-limits.txt`
- [x] 1.2 `scripts/load/guard.sh`: load-average and `/healthz` guard, own PIDs only; prove it aborts with a 0.01 threshold
- [x] 1.3 `scripts/load/run-target.sh`: build or reuse the production image, create the capped scratch volume, start the container (memory 1 GiB, 2 CPUs, loopback random port), print and assert the target
- [x] 1.4 Node generator (`scripts/load/gen.mjs`) with signed requests, latency histogram, error classes, RSS/fd/event-loop sampling through `docker stats` and `/proc`
- [ ] 1.5 Check which of k6/autocannon is already cached; use it only if present

## 2. Baseline and ramp
- [x] 2.1 Small GET/PUT/HEAD/LIST baseline with p50/p95/p99
- [x] 2.2 256 MiB streaming PUT/GET with Range, SHA-256 round trip, RSS peak
- [x] 2.3 Multipart with 64 parts of 5 MiB
- [x] 2.4 Ramp 1, 10, 50, 200, 500 connections: knee, error classes, RSS, fds, event-loop lag, SQLite busy errors
- [x] 2.5 Idle recovery: fds and RSS against the pre-test values

## 3. Abuse
- [x] 3.1 Slowloris, half-open, 1 MiB headers
- [x] 3.2 Rate-limit keying: one IP flood, spoofed `X-Forwarded-For` with `TRUST_PROXY` off, with 1 hop, and with many real addresses
- [x] 3.3 10 000 aborted uploads, temp-file walk
- [x] 3.4 20 000 tiny objects and a 100 000-key listing with pagination
- [x] 3.5 Disk full on a 256 MiB volume, recovery after freeing space

## 4. MCP under load
- [x] 4.1 100 concurrent SDK sessions
- [x] 4.2 Call flood, huge arguments, deep nesting
- [x] 4.3 Approval-creation flood (pending cap), huge-bucket listing and prepare
- [x] 4.4 Slow and idle clients
- [x] 4.5 Auth-failure flood

## 5. Soak and crash
- [ ] 5.1 30-minute soak at about 50 % of the knee, 10 s sampling, slope fits
- [x] 5.2 SIGTERM during active uploads, checksum verification
- [x] 5.3 SIGKILL during active uploads, restart, integrity check, maintenance sweep
- [ ] 5.4 `lvs3-verify-030.py` against the restarted instance

## 6. Findings and conclusions
- [x] 6.1 Every defect: red test, fix, re-run; list open items
- [x] 6.2 Conclusion per owner question, recommended pod limits, rate limits, single-replica statement
- [ ] 6.3 Manifest changes in the repo only (not by hand on the cluster), if the numbers demand them
- [ ] 6.4 `openspec validate load-and-abuse-tests --strict`


## Open items at release (honest status)
- [ ] 5.1 30-minute soak NOT run (the guard stopped an 8-minute attempt at load 6.03)
- [ ] 5.4 `lvs3-verify-030.py` was run against production after the release (55/55), not against the restarted scratch instance
- [ ] 6.3 No manifest change was driven by the numbers (the CPU limit 2 is noted in FINDINGS.md)
- [ ] 6.4 `openspec validate load-and-abuse-tests --strict` to be re-run after archiving decisions
