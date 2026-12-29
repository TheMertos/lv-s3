# Tasks

## 1. Roadmap migration
- [x] 1.1 Rewrite `docs/ROADMAP.md` as a pointer to `openspec/` plus the not-planned list with reasons
- [x] 1.2 Version 0.3.0 in root, backend and frontend `package.json`; CHANGELOG, README, `docs/object-serving.md`, SECURITY.md notes

## 2. Interop and browsers
- [x] 2.1 `scripts/interop/` scripts for aws-cli, boto3, JS SDK, rclone, curl (results: see the release report)
- [x] 2.2 Playwright script for Chromium and Firefox (own PIDs recorded, closed afterwards)
- [x] 2.3 Rollback rehearsal: 0.2.0 build on the data written by 0.3.0 (`scripts/dev/rollback-rehearsal.sh`, evidence `release/rollback-rehearsal.txt`; one documented limitation: non-ASCII keys)

## 3. Release
- [ ] 3.1 Push to main, run Jenkins `lv-s3-main`, record run and digest
- [ ] 3.2 Backup, rollback line, deploy.sh to namespace corenty only, measure the downtime window
- [ ] 3.3 Post-deploy: 28-check script, new checks, byte equality, bucket root 403, anonymous PUT/DELETE 403, data survived
- [ ] 3.4 Browser PDF check against the public link before and after the release

## 4. Close out
- [ ] 4.1 Archive finished changes with `openspec archive <name> --yes`
- [ ] 4.2 `openspec validate --all --strict`
