# Design

## Context

0.2.0 was released through Jenkins job `lv-s3-main` (run #2), image digest-pinned in `deploy/k8s/corenty/kustomization.yaml`, deployed with `deploy.sh` (backup, rollback line, rolling apply, auto-rollback on failed rollout).
The host network is slow (about 10 Mb/s), so every long operation runs in the background with generous timeouts.

## Goals / Non-Goals

**Goals:** one repeatable procedure, evidence for every claim, documented non-goals.
**Non-Goals:** blue/green (single replica and one RWO volume make Recreate the honest model), Docker Hub publishing, touching other namespaces or the Corenty repo.

## Decisions

### Rollback keeps working
Defaults that would break the 0.2.0 image stay off: sealed format v2 is opt-in (`AT_REST_FORMAT_VERSION`), new sidecar and bucket-meta keys are additive. A rehearsal with the 0.2.0 image on a copy of the data is part of the gate.
*Alternative considered:* flipping v2 on by default - rejected, see the api-compat design.

**Measured limitation (rehearsal `rollback-rehearsal.txt`).** 0.2.0 never percent-decoded object keys: a client that sent a
non-ASCII or reserved character stored the object under its *encoded* name. 0.3.0 decodes once, like S3, and stores the real
name. After a rollback, ASCII keys, sealed (format 1) objects, multipart objects and the stored headers all read back
byte-identically under 0.2.0, but a non-ASCII key written by 0.3.0 is not addressable from its encoded URL (404). It is not lost:
the file stays on disk and is served again after rolling forward. Production holds four ASCII-only objects (checked read-only
before the release), so nothing live is affected. Format 2 sealed objects are opt-in for the same reason.

### Downtime
With strategy `Recreate` and a ReadWriteOnce hostpath volume the window is the time from old pod termination (graceful drain, up to 25 s for in-flight transfers) to the new pod's readiness (about 25 s in the 0.2.0 rollout). The drain is shortened by the readiness flip and `preStop`; an
external 1 Hz probe measures and records the actual window.
*Alternative considered:* RollingUpdate with two pods on one SQLite file - rejected, unsafe.

### Evidence layout
`/root/projects/lv-s3-reports/<change>/red-*.txt`, `green-*.txt`, `mutation-*.txt`, `interop-*.txt`, `screenshots/`.

### Stale statements in the Corenty repo
The Corenty repo is read-only for this work. Lines that still say lv-s3 has no Range/ETag are listed in the final report for the owner.

## Risks / Trade-offs

- Real-client tests depend on installable client versions on a slow link; versions are recorded in the report.
- Firefox headless PDF rendering uses pdf.js; Chromium headless uses the PDF viewer; both are checked because behaviours differ.
