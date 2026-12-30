# lv-s3 in the Corenty namespace

`deployment.yaml` mirrors the live Deployment `lvs3` (namespace `corenty`, S3 `cdn.corenty.com`). The image is pinned by digest in
`kustomization.yaml`; `deploy.sh sha256:<digest>` backs `/data` up to `/root/backups/lvs3-<UTC>.tgz`, writes the rollback line,
applies and waits (rolls back by itself if the pod never becomes ready).

Not managed here, never delete: Secret `lvs3-secrets` (master key), PVC `lvs3-data`, Service `lvs3`, Ingress `cdn`.
Other instances of lv-s3 on the cluster (namespace `private-web`) are unrelated and must not be touched.

Images come from the Jenkins job `lv-s3-main` (`Jenkinsfile`): `localhost:32000/corenty/lv-s3@sha256:...`.

## Release state (update after every rollout)

- Live: `sha256:2c498e029f3cbd5cbdf9805ae7b658165ba2b19e6463c116987b3546c55e55c5` = **0.4.0** (includes everything of 0.3.0), built by Jenkins `lv-s3-main` #8 from commit `7dadd1f`; deployed with `deploy.sh` (backup of `/data` taken first, digest pinned). The MCP listener is **not enabled** in the live pod (`deploy/k8s/corenty-mcp/` is an opt-in overlay that needs the Secret `lvs3-mcp-tokens`).
- Rollback line (previous live version 0.2.0): `kubectl -n corenty set image deploy/lvs3 lvs3=localhost:32000/corenty/lv-s3@sha256:927ce706d163a1bab8fcb484cc67db227c7e443c2b167f7db7fc483cf4f2fb0f && kubectl -n corenty rollout status deploy/lvs3`. The two additive tables of 0.4.0 stay in the database and are ignored by 0.2.0 (rehearsed with `scripts/dev/rollback-rehearsal.sh`).
- Outage window of the rollout: about 22 s (HTTP 503 between the pod replacement start and the new pod's readiness), measured from outside with `scripts/dev/downtime-monitor.sh`.
- The pod now runs with a hardened security context (seccomp RuntimeDefault, no privilege escalation, all capabilities dropped except CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID; no service-account token; CPU limit 2). `runAsNonRoot` stays unset because the entrypoint chowns the data volume first.
- Rollout recipe: `scripts/dev/rollback-rehearsal.sh`, then `bash deploy/k8s/corenty/deploy.sh sha256:<digest>` with `scripts/dev/downtime-monitor.sh` running from outside, then the post-deploy verification (public PDFs byte-equal, bucket root 403, anonymous PUT/DELETE 403, `/mcp` 403 on the public host).
