# Tasks

## 1. Red tests first
- [ ] 1.1 Unit: client IP resolution (hops, spoof, malformed, off) + throttler/lockout use the same function
- [ ] 1.2 Unit/e2e: disk-full fault injection on PUT, UploadPart, Complete, Copy; no temp files; old object intact
- [ ] 1.3 Unit: orphan cleanup (old/fresh uploads, orphan dirs, live temp, single-flight)
- [~] 1.4 NOT PLANNED: compression (see release-0-3-0 / scope-and-non-goals: reverse proxy concern, regression risk, no benefit for PDF/image/video)
- [ ] 1.5 e2e: key encoding (double encoding, plus, NFC/NFD, emoji, dot-dot, reserved, 1024/1025 bytes), signed and anonymous
- [ ] 1.6 e2e: large object by multipart (single PUT above the limit refused with EntityTooLarge, multipart of 3 parts works), 10000 part bound
- [ ] 1.7 e2e: graceful shutdown with an in-flight download and upload (child process), readiness flips
- [ ] 1.9 e2e: admin routes with a non-numeric or unknown id answer 400/404, never 500 with SQL text (found by the interop helper: DELETE /service-accounts/None -> 500 'no such column: NaN')
- [ ] 1.8 e2e: /health on S3 port, /metrics auth and counters, log lines contain no signature

## 2. Implementation
- [ ] 2.1 `resolveClientIp` rewrite, admin + S3 use it
- [ ] 2.2 `common/storage-errors.ts` and wiring
- [ ] 2.3 MaintenanceModule (cleanup job) + readiness free space
- [~] 2.4 NOT PLANNED: compression (see 1.4)
- [ ] 2.5 Key handling fixes found by 1.5
- [ ] 2.6 Single PUT limit, multipart bounds, docs
- [ ] 2.7 Graceful shutdown (both ports), manifest
- [ ] 2.8 Health/metrics/log hygiene/security headers

## 3. Verification
- [ ] 3.1 Full suites green, saved
- [ ] 3.2 Mutation checks: trust the first XFF entry, skip temp cleanup on error, compress ranges - each makes a named test fail
- [ ] 3.3 Real clients: aws-cli multipart of a 200 MiB file, rclone sync with unicode names, curl compressed/uncompressed, browser text and PDF
- [ ] 3.4 `openspec validate robustness --strict`
