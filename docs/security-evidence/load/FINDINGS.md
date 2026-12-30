# Load and abuse test findings (0.4.0)

Run by the project on a throwaway container from the production image (loopback only, 1 GiB memory, 2 CPUs, size-capped loopback ext4 volume, generator under nice/ionice, guard with load limit 6). All numbers are from this single host; nothing here is independent or external testing. Raw result files are in this directory.

## Results against the specification

| Item | Result | File |
| --- | --- | --- |
| Small GET/PUT/HEAD/LIST, concurrency 8 | 0 % errors, p99 34-114 ms (**20 s per operation, not 60 s as specified**) | `baseline-main.txt` |
| Large streaming | single PUT is capped by design (`EntityTooLarge` above `S3_MAX_SINGLE_PUT_BYTES`, so the 256 MiB single PUT of the spec is answered 400); 96 MiB single PUT/GET SHA-256 equal, Range exact 4/4, RSS peak 135 MiB; 320 MiB multipart (64 x 5 MiB) SHA-256 equal, no part or tmp file left, RSS peak 160 MiB | `large-main.txt`, `multipart-main.txt` |
| Ramp 1, 10, 50, 200, 500 connections (60 s each) | no errors, no resets, knee **not reached** (p99 1.7 s at 500); throughput saturates at about 310 req/s of 2 KiB objects (about 135 % of one core), so latency grows linearly with concurrency; RSS max 165 MiB; 0 restarts; fds back to baseline; SQLite busy 0 | `ramp-main.txt` |
| Slowloris 2 000 connections for 120 s | health p99 9 ms, all 2 000 closed by the server | `slow-main.txt` |
| Half-open 2 000 connections | **defect**: before the fix 0 of 2 000 were ever closed by the server (Node starts no timer before the first byte); fixed with a first-byte timeout (15 s, `FIRST_BYTE_TIMEOUT_MS`): 2 000/2 000 closed, fds back to baseline | `slow-halfopen-after-fix.txt`, `red-first-byte-timeout.txt` |
| 1 MiB header block | 431, server up | `slow-main.txt` |
| Rate-limit keying | untrusted proxy, 5 000 requests with changing `X-Forwarded-For`: 4 901 throttled (required at least 3 920); one trusted hop: counted against the appended address (1 900 of 2 000 throttled); 200 distinct real addresses x 10: 0 throttled | `spoof-sp1.txt`, `spoof-sp2.txt` |
| 10 000 aborted uploads | 0 tmp files, 0 visible partial objects, fds equal baseline; RSS stays at 400-440 MiB afterwards (heap not returned, plateau, not growth) | `aborts-main.txt` |
| 20 000 tiny objects, 100 000-key listing | 0 write errors, 20 000 SHA-256 equal; 100 000 distinct sorted keys, 100 pages, p99 1.17 s per page, RSS max 498 MiB. Every page costs about 0.77 s regardless of position (the listing walks the bucket on every page): fine at 100 000, linear beyond; not changed in 0.4.0 | `many-main.txt` |
| Disk full (256 MiB volume) | the first failing write is a clean `503 ServiceUnavailable`; later attempts in the same loop ended in connection resets (status 0) rather than 503; no tmp debris, 12 existing objects intact, `/health/ready` on the S3 port 503 while full, writes succeed again after freeing space without restart | `diskfull-df.txt` |
| MCP 100 sessions (60 s) | 0 init failures, no dropped session; the single read token's 6 000/min limit answered most calls `rate_limited`; executed calls p99 406 ms; RSS max 426 MiB; fds back | `mcpsessions-main.txt` |
| MCP call flood | 5 000 calls in 7.6 s: exactly 120 executed, 4 880 `rate_limited`, server CPU 146 % of one core (limit 150 %) | `mcpflood-mcp2.txt` |
| MCP huge arguments | 50 MiB body 413; 10 000-level nesting, 100 000-element array, 900 KB text: refused with `invalid_input` / `too_large`; RSS growth 3 MiB | `mcphuge-main.txt` |
| MCP approval flood | 10 000 `_prepare` calls by one token: 20 approvals (the cap), 5 980 `too_many_pending`, 4 000 `rate_limited`; 20 rows in the table | `mcpapprovals-main.txt` |
| MCP huge bucket | `object_list` 433 ms; `usage` 8.1 s (bounded count, `complete:false`); delete prepare on 80 000 objects refused `too_many_objects` | `mcpbig-main.txt` |
| MCP idle and silent connections | 500 partial-request connections get 408 and are closed (about 10-30 s), silent ones closed by the first-byte timeout, fds back to baseline | `mcpidle-mcp2.txt` |
| MCP auth flood | 20 000 wrong tokens in 3.7 s: 10 x 401 then 429; CPU 134 % of one core; the valid token from the locked address is also 429 (cross-address behaviour is proven by `http-listener.spec.ts`, because the container port mapping makes all clients one address) | `mcpauth-main.txt` |
| SIGTERM during 8 concurrent 64 MiB uploads | container stopped after 4.5 s, all 8 uploads completed (200), all 8 intact after restart, 0 tmp files | (recorded in the run output; `crash-main.txt` holds the SIGKILL run) |
| SIGKILL during the same | no partial object visible: every object is whole (SHA-256 equal to the source) or absent; killed uploads leave `.tmp` files that the maintenance sweep removes after `MAINTENANCE_STRAY_MAX_AGE_HOURS` (24) | `crash-main.txt` |
| Guard | aborts a trivial run at threshold 0.01 and its own PID only; a soak run was aborted by the guard at load 6.03 | `guard-proof.txt` |

## Not done or not proven

- **30-minute soak: NOT RUN.** The 8-minute attempt was stopped by the guard (host load 6.03, other work on the node). No slope fit exists. Memory behaviour is only evidenced by the ramp (RSS 119 MiB 60 s after load, pre-test 130 MiB) and the abort storm plateau.
- Baseline ran 20 s per operation instead of 60 s; the 100 MiB-class single PUT was 96 MiB (see above).
- Event-loop lag was not measured directly; the health endpoint latency during the ramp (p99 9-18 ms at every level) is the only proxy.
- 100 000-key listing and `usage` cost grow linearly with the bucket (see above): not fixed.
- Per-request CPU is about 3-4 ms (two credential lookups, decrypt, metadata); one instance saturates near 310 req/s on 2 cores. In front of a caching CDN this is ample; direct heavy traffic needs a credential cache (not part of 0.4.0).

## Recommendation

Keep memory 1 GiB (peak 498 MiB in the worst test). The manifest adds `limits.cpu: 2`: the live pod had none, and the test shows the process uses up to about 1.5 cores, so 2 does not throttle it but is a new constraint; revert it if you prefer. `replicas: 1` stays (SQLite and in-process locks).
