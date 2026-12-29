# lv-s3 in the Corenty namespace

`deployment.yaml` mirrors the live Deployment `lvs3` (namespace `corenty`, S3 `cdn.corenty.com`). The image is pinned by digest in
`kustomization.yaml`; `deploy.sh sha256:<digest>` backs `/data` up to `/root/backups/lvs3-<UTC>.tgz`, writes the rollback line,
applies and waits (rolls back by itself if the pod never becomes ready).

Not managed here, never delete: Secret `lvs3-secrets` (master key), PVC `lvs3-data`, Service `lvs3`, Ingress `cdn`.
Other instances of lv-s3 on the cluster (namespace `private-web`) are unrelated and must not be touched.

Images come from the Jenkins job `lv-s3-main` (`Jenkinsfile`): `localhost:32000/corenty/lv-s3@sha256:...`.

## Release state (update after every rollout)

- Live: `sha256:927ce706d163a1bab8fcb484cc67db227c7e443c2b167f7db7fc483cf4f2fb0f` (0.2.0). `main` is at 0.3.0 and is **not deployed yet**: the Jenkins builds `lv-s3-main` #4 and #5 failed in `npm ci` inside the build pod (`Exit handler never called!`, then `ETIMEDOUT` to registry.npmjs.org), #6 never got a pod. The same install takes 8 s elsewhere with the same lockfile, so retry when the cluster's pod egress is healthy and the CI container cap (2) is free.
- The `deployment.yaml` here already carries the 0.3.0 settings (`SHUTDOWN_GRACE_MS`, `SHUTDOWN_NOTICE_MS`, `terminationGracePeriodSeconds: 40`); they are harmless on 0.2.0 (unknown variables are ignored). Do NOT set `AT_REST_FORMAT_VERSION=2` while 0.2.0 is the rollback target.
- Rollout recipe: `scripts/dev/rollback-rehearsal.sh`, then `bash deploy/k8s/corenty/deploy.sh sha256:<digest>` with `scripts/dev/downtime-monitor.sh` running from outside, then `python3 lvs3-verify-030.py` (55 checks, creates and deletes its own temporary service account and private bucket through the admin API).

