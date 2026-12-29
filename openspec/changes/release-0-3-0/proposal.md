# Proposal

## Why

The owner asked to close every known gap of lv-s3 and to manage all roadmaps through OpenSpec. After the five feature changes, the release itself
(version, documentation, interoperability evidence, rollout and rollback of 0.3.0 on `<public S3 host>`) and a conscious list of things that are NOT
planned must be specified and tracked in the same way, so `docs/ROADMAP.md` can become a short pointer.

## What Changes

- Release 0.3.0 (additive, no schema migration): version bump in all manifests, CHANGELOG, README, docs, `docs/object-serving.md` rewritten for the new behaviour.
- Interoperability suite with real clients (aws-cli, boto3, @aws-sdk/client-s3, rclone, curl --aws-sigv4) and real browsers (Chromium, Firefox) as repeatable scripts under `scripts/interop/`.
- Release procedure: Jenkins `lv-s3-main`, digest-pinned deploy with backup and rollback line, verification from outside.
- `docs/ROADMAP.md` becomes a pointer to `openspec/` and lists only deliberately unplanned items with reasons.
- Deliberately NOT planned items are recorded as requirements of `scope-and-non-goals`.

## Capabilities

### New Capabilities
- `release-process`: how a version is released, verified and rolled back.
- `scope-and-non-goals`: S3 features lv-s3 intentionally does not implement, with the error it answers.
- `interoperability-evidence`: which clients must pass which operations before a release.

### Modified Capabilities

## Impact

- `package.json` versions, `CHANGELOG.md`, `README.md`, `docs/*`, `openspec/*`, `scripts/interop/*`, `deploy/k8s/corenty/*`, `Jenkinsfile` (unchanged unless tests need new tools).
