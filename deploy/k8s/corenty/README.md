# lv-s3 in the Corenty namespace

`deployment.yaml` mirrors the live Deployment `lvs3` (namespace `corenty`, S3 `cdn.corenty.com`). The image is pinned by digest in
`kustomization.yaml`; `deploy.sh sha256:<digest>` backs `/data` up to `/root/backups/lvs3-<UTC>.tgz`, writes the rollback line,
applies and waits (rolls back by itself if the pod never becomes ready).

Not managed here, never delete: Secret `lvs3-secrets` (master key), PVC `lvs3-data`, Service `lvs3`, Ingress `cdn`.
Other instances of lv-s3 on the cluster (namespace `private-web`) are unrelated and must not be touched.

Images come from the Jenkins job `lv-s3-main` (`Jenkinsfile`): `localhost:32000/corenty/lv-s3@sha256:...`.
