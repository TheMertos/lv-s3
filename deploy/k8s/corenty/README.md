# lv-s3 in the Corenty namespace

`deployment.yaml` mirrors the live Deployment `lvs3` (namespace `corenty`, S3 `cdn.corenty.com`). The image is pinned by digest in
`kustomization.yaml`; `deploy.sh sha256:<digest>` backs `/data` up to `/root/backups/lvs3-<UTC>.tgz`, writes the rollback line,
applies and waits (rolls back by itself if the pod never becomes ready).

Not managed here, never delete: Secret `lvs3-secrets` (master key), PVC `lvs3-data`, Service `lvs3`, Ingress `cdn`.
Other instances of lv-s3 on the cluster (namespace `private-web`) are unrelated and must not be touched.

Images come from the Jenkins job `lv-s3-main` (`Jenkinsfile`): `localhost:32000/corenty/lv-s3@sha256:...`.

## Release state (update after every rollout)

- Live: `sha256:a4a3d02ca4d1c767c70a981f30bb97fbe57898735387688c75acc834892b1a6c` = **0.5.0** (ListMultipartUploads, parallel-upload 500 fix, percent-encoded copy source), built by Jenkins `lv-s3-main` #9 from commit `3df84f6`; deployed with `deploy.sh` at 2027-01-02 01:44 UTC (backup `/root/backups/lvs3-20270102T014416Z.tgz`, 16 entries). No GitHub workflow exists or is used. S3 rate limit stays explicit: `S3_THROTTLE_LIMIT=60000` per minute (lv-s3 default 300 is too low for a registry push).
- Rollback line (previous live version 0.4.0): `kubectl -n corenty set image deploy/lvs3 lvs3=localhost:32000/corenty/lv-s3@sha256:2c498e029f3cbd5cbdf9805ae7b658165ba2b19e6463c116987b3546c55e55c5 && kubectl -n corenty rollout status deploy/lvs3`. Rehearsed with `PREV=/tmp/v040 scripts/dev/rollback-rehearsal.sh` (ALL PASS). Storage format unchanged.
- Outage window of the 0.5.0 rollout: about 26 s (apply 01:44:18, ready 01:44:44 UTC; the outside monitor did not start, so this is the kubectl window, not a measured HTTP 503 window).
- Post-deploy proofs: public PDFs byte-equal (CV, MVP proof, StartupQatar deck); QSTP deck in the bucket is unchanged by the rollout (same hash as in the pre-deploy backup) but differs from the newer local copy; content-type application/pdf, accept-ranges bytes, `/mcp` 403, pod listens on 9000/9001 only, live check on a throwaway bucket (ListMultipartUploads, CopyObject, DeleteObjects, Range, 16 parallel multipart, scope checks) all pass, bucket and account deleted.
- Known issue (not fixed in 0.5.0): a ranged GET with `x-amz-checksum-mode: ENABLED` (default of current boto3) returns the whole-object checksum header, so boto3 raises a checksum error on Range reads of objects that have a stored checksum. Works with `response_checksum_validation='when_required'`.
- Outage window of the rollout: about 22 s (HTTP 503 between the pod replacement start and the new pod's readiness), measured from outside with `scripts/dev/downtime-monitor.sh`.
- The pod now runs with a hardened security context (seccomp RuntimeDefault, no privilege escalation, all capabilities dropped except CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID; no service-account token; CPU limit 2). `runAsNonRoot` stays unset because the entrypoint chowns the data volume first.
- Rollout recipe: `scripts/dev/rollback-rehearsal.sh`, then `bash deploy/k8s/corenty/deploy.sh sha256:<digest>` with `scripts/dev/downtime-monitor.sh` running from outside, then the post-deploy verification (public PDFs byte-equal, bucket root 403, anonymous PUT/DELETE 403, `/mcp` 403 on the public host).
