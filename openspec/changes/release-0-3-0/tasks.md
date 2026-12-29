# Tasks

## 1. Roadmap migration
- [x] 1.1 Rewrite `docs/ROADMAP.md` as a pointer to `openspec/` plus the not-planned list with reasons
- [x] 1.2 Version 0.3.0 in root, backend and frontend `package.json`; CHANGELOG, README, `docs/object-serving.md`, SECURITY.md notes

## 2. Interop and browsers
- [x] 2.1 `scripts/interop/` scripts for aws-cli, boto3, JS SDK, rclone, curl (results: see the release report)
- [x] 2.2 Playwright script for Chromium and Firefox (own PIDs recorded, closed afterwards)
- [x] 2.3 Rollback rehearsal: 0.2.0 build on the data written by 0.3.0 (`scripts/dev/rollback-rehearsal.sh`, evidence `release/rollback-rehearsal.txt`; one documented limitation: non-ASCII keys)

## 3. Release
- [ ] 3.1 Push to main, run Jenkins `lv-s3-main`, record run and digest -- BLOCKED, not done. Pushed (HEAD 77c7424). Jenkins runs #3 (aborted by me: code changed), #4 and #5 (FAILURE: `npm ci` in the build pod died with `Exit handler never called!` and `npx` got `ETIMEDOUT` to registry.npmjs.org after ~81 s, twice; the same `npm ci` with the same lockfile, node 20.20.2 and npm 10.8.2 and a clean cache takes 8 s here, `release/npm-ci-repro-clean.txt`), #6 (aborted by me: queued without a pod for 10 min behind other projects' pipelines at the container cap of 2). No image digest exists. Logs: `release/jenkins-run{3,4,5,6}*.txt`, `jenkins-run4-full.txt`, `jenkins-run5-full.txt`
- [ ] 3.2 Backup, rollback line, deploy.sh to namespace corenty only, measure the downtime window -- NOT DONE: no image to deploy. The cluster was left unchanged (still `sha256:927ce706d163...`, pod `lvs3-7fdf757fcc-xhtwg` since 2026-12-28 16:08, 0 restarts, deployment generation 5). Prepared and read-only checked: `deploy.sh` DRY_RUN render (diff against the live Deployment is exactly `SHUTDOWN_GRACE_MS`, `SHUTDOWN_NOTICE_MS`, grace period 30 -> 40 s), `scripts/dev/verify-backup.sh` (run against the 0.2.0-era backup: gzip OK, SQLite integrity ok), `scripts/dev/downtime-monitor.sh`, production object names (4 ASCII files, no `%`/`+`/space/non-ASCII), 305 GB free
- [ ] 3.3 Post-deploy: 28-check script, new checks, byte equality, bucket root 403, anonymous PUT/DELETE 403, data survived -- NOT DONE against production. Done instead: `lvs3-verify-030.py --no-writes` against LIVE 0.2.0 (`release/verify-030-BEFORE-readonly-0.2.0.txt`: 24/29, the 5 failures are exactly the 0.3.0-only features) and the full script (55 checks) against the locally built production image booted like the manifest (`release/verify-030-REAL-IMAGE-local.txt`: 55/55, byte equality of the three QSTP PDFs, 0 temp accounts left)
- [ ] 3.4 Browser PDF check against the public link before and after the release -- BEFORE done (Firefox 159 and Chromium 161, 20 pages, 94.8 % / 94.7 % non-white, screenshots looked at: `release/browser/before/`); AFTER not done (nothing was released)

## 3b. Security and load gate (added with 0.4.0; blocks 3.1)
- [ ] 3b.1 `mcp-server` section 8 (security acceptance items 1-11) green with evidence in `reports/security/`
- [ ] 3b.2 `load-and-abuse-tests` finished: no open defect, every NOT PROVEN item named
- [ ] 3b.3 Rollback rehearsal repeated with the 0.4.0 migration applied (0.2.0 image on a copy of the data)
- [ ] 3b.4 Network probe from a restricted pod in namespace ci passes 3 times in a row within 5 s each; otherwise stop and record the exact commands in `deploy/k8s/corenty/README.md`

## 4. Close out
- [ ] 4.1 Archive finished changes with `openspec archive <name> --yes` -- deliberately NOT done: the six changes describe behaviour that is implemented, tested and pushed but not live. Archiving moves the specs into `openspec/specs/` as the current truth; do it after the release
- [x] 4.2 `openspec validate --all --strict` (6 passed, 0 failed)
