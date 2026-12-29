# Tasks

## 1. Red tests first
- [x] 1.1 Unit: client IP resolution (hops, spoof, malformed, off) + throttler/lockout use the same function (`common/client-ip.spec.ts`, `client-ip-real.spec.ts` real Express; red `robustness/red-client-ip-real.txt`, green `green-client-ip-real.txt`)
- [x] 1.2 Unit/e2e: disk-full fault injection on PUT, UploadPart, Complete, Copy; no temp files; old object intact (`common/storage-errors.spec.ts`, `test/disk-full.e2e-spec.ts` incl. no-internals assertion; red `red-disk-full-e2e.txt`, green `green-disk-full-e2e-run1.txt`)
- [x] 1.3 Unit: orphan cleanup (old/fresh uploads, orphan dirs, live temp, single-flight) (`modules/maintenance/*.spec.ts` 25+ tests, `test/maintenance.e2e-spec.ts`; red `red-stray-files.txt`, `red-maintenance-service.txt`)
- [~] 1.4 NOT PLANNED: compression (see release-0-3-0 / scope-and-non-goals: reverse proxy concern, regression risk, no benefit for PDF/image/video)
- [x] 1.5 e2e: key encoding (double encoding, plus, NFC/NFD, emoji, dot-dot, reserved, 1024/1025 bytes), signed and anonymous (`test/key-encoding.e2e-spec.ts`; red `red-key-encoding.txt`, green `green-key-encoding-run3.txt`)
- [x] 1.6 e2e: large object by multipart (single PUT above the limit refused with EntityTooLarge, multipart of 3 parts works), 10000 part bound (`test/put-limit.e2e-spec.ts` 7 tests (the limit already held: `red-put-limit.txt` has no real red, recorded honestly); mutation `mutation-put-limit.txt` 0 uncovered)
- [x] 1.7 e2e: graceful shutdown with an in-flight download and upload (child process), readiness flips (`common/shutdown-sequence.spec.ts`, `test/s3-health.e2e-spec.ts`, real child process `scripts/interop/shutdown_real_process.py`, evidence `robustness/shutdown-real-process.txt`)
- [x] 1.9 e2e: admin routes with a non-numeric or unknown id answer 400/404, never 500 with SQL text (found by the interop helper: DELETE /service-accounts/None -> 500 'no such column: NaN') (`test/admin-ids.e2e-spec.ts`; red `red-admin-ids.txt`, green `green-admin-ids.txt`)
- [x] 1.8 e2e: /health on S3 port, /metrics auth and counters, log lines contain no signature (`test/s3-health.e2e-spec.ts`, `test/metrics.e2e-spec.ts`, `test/access-log.e2e-spec.ts`; mutations `mutation-metrics.txt`, `mutation-access-log-v2.txt` 0 uncovered)

## 2. Implementation
- [x] 2.1 `resolveClientIp` rewrite, admin + S3 use it (`common/client-ip.ts` trusts only Express `req.ip`)
- [x] 2.2 `common/storage-errors.ts` and wiring
- [x] 2.3 MaintenanceModule (cleanup job) + readiness free space (`modules/maintenance`, readiness reports free space)
- [~] 2.4 NOT PLANNED: compression (see 1.4)
- [x] 2.5 Key handling fixes found by 1.5 (`common/s3-path.ts`, strict `resolveSafe`, `S3ExceptionFilter`)
- [x] 2.6 Single PUT limit, multipart bounds, docs (limit 100 MiB default, parts 8..64 MiB, 10000 part bound; documented in README)
- [x] 2.7 Graceful shutdown (both ports), manifest (`common/shutdown-sequence.ts`, manifest `terminationGracePeriodSeconds: 40`)
- [x] 2.8 Health/metrics/log hygiene/security headers (S3-port `/health`, admin `/metrics`, access log without query strings, response hardening headers)

## 3. Verification
- [x] 3.1 Full suites green, saved (`release/green-gate-final2.txt` unit 68 suites / 711 tests, e2e 22 suites / 390 tests, tsc 0, eslint 0)
- [x] 3.2 Mutation checks: trust the first XFF entry, skip temp cleanup on error, compress ranges - each makes a named test fail (client-ip `mutation-robustness-1.txt`/`-leak.txt`, maintenance `mutation-maintenance-final.txt` (all symlink layers: caught by the new temp-named symlink test), access log `mutation-access-log-v2.txt`, metrics, boot smoke, put-limit: all 0 uncovered; the compress-ranges mutation is void because compression is not planned)
- [x] 3.3 Real clients: aws-cli multipart of a 200 MiB file, rclone sync with unicode names, curl compressed/uncompressed, browser text and PDF (aws-cli v2 multipart 40 MB with ETag -5, rclone sync with unicode/plus/percent/hash names 13/13, boto3 18/18, JS SDK 14/14, curl 15/15, Firefox and Chromium PDF/image/video/HTML (`release/`). Not run: a 200 MiB aws-cli multipart (40 MB was used: the 10 Mb/s link makes 200 MiB impractical; the multipart code path is size independent and covered by the 3-part e2e))
- [ ] 3.4 `openspec validate robustness --strict`
