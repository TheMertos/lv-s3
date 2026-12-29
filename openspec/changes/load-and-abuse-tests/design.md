# Design

## Context

Live facts read with `kubectl get` (read only): Deployment `lvs3`, `requests cpu 100m / memory 256Mi`, `limits memory 1Gi` (no CPU limit), PVC `lvs3-data` 20 Gi on `microk8s-hostpath`, Recreate strategy,
one replica. The node has 8 cores and about 31 GiB RAM and runs Corenty, Ajaw, Ember, Jenkins and Traefik. The host uplink is slow, so no test may generate external traffic.

## Goals / Non-Goals

**Goals:** realistic numbers under the live pod's memory limit; a safe runner that cannot hurt the node; a defect list; recommended limits.
**Non-Goals:** testing the cluster network or ingress, multi-replica behaviour, TLS cost, anything against the live URL.

## Decisions

### A container from the production image, not the live pod and not a bare Node process
The throwaway instance is the image built from `backend/Dockerfile` (the same one Jenkins builds), started with `docker run --memory 1g --cpus 2 --read-only`-compatible mounts, so the
entrypoint, the user switch, `tini` and the native modules are the production ones. *Alternative considered:* `node dist/main` on the host. Rejected: it skips the image's entrypoint and
cannot enforce the memory limit the way the kubelet does. *Alternative considered:* a pod in the cluster. Rejected: it competes with production for node CPU and the owner ruled it out.

### Scratch volume with a hard size cap
A loop-mounted ext4 file (or a tmpfs when loop mounts are not permitted) of 4 GiB for the general runs and 256 MiB for the disk-full run, so a runaway test cannot fill the host disk. Created and
removed by the runner.
*Alternative considered:* a plain directory with a quota check in the generator. Rejected: a generator bug would still fill the disk.

### Generator: Node with the repo's own dependencies
`autocannon` or `k6` are used only if already cached; otherwise the generator is a small Node program (undici/`http`) plus `aws4` for signing, so no download is needed. Correctness under load uses
the real clients already in `scripts/interop/` (boto3, aws-cli, JS SDK) on a sample of objects. *Alternative considered:* stalling on downloads of k6. Rejected by the owner's instruction.

### Abort guard as a separate process
The guard samples `uptime` and `kubectl get --raw /healthz` every 5 s in its own process and kills only the PIDs and container the runner recorded, so a hung generator cannot disable it.
It is proven with a 0.01 threshold before the first real run.

### Pass criteria fixed first
The numbers in the specs were chosen from the live limits (1 GiB, streaming design, SQLite single writer) before any run. If a run shows a criterion is wrong, the spec is changed in a separate,
recorded edit with the reason; a result is never reported against a criterion edited afterwards without saying so.

### Defect handling
A failed criterion is a defect unless the owner decides otherwise. Each gets a red test in `backend`, a fix, and a re-run of the scenario; an open defect blocks the Jenkins release
(`release-0-3-0` task 3b.2).

## Risks / Trade-offs

- A loopback test has no network latency or bandwidth limit, so it measures the server, not what clients over the real uplink experience; the report says so.
- The test host's disk and CPU differ from the pod's hostpath volume; absolute numbers are indicative, the knee ratio and leak trends are what carry over.
- A 2-core cap with 8 cores on the node is a ceiling, not a guarantee; the guard protects neighbours, and the report records the node load before and after.
- Running generator and server on the same host shares CPU; the generator is niced and the cap keeps the server at a realistic share.
- Soak time (30 minutes minimum) is inside the time box only if security acceptance finishes first; otherwise the soak is reported as not run.
