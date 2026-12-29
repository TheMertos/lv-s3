# Proposal

## Why

lv-s3 is one pod with SQLite on one RWO volume, limits `requests cpu 100m / memory 256Mi`, `limits memory 1Gi`, and it shares a single node with other production services whose uplink is
already poor. Nobody has measured what heavy or abusive traffic does to it: where the throughput knee is, whether a flood is answered with clean S3 errors or with resets, whether
memory and file descriptors return to baseline, whether aborted uploads leave debris, whether a hard kill leaves visible half-written objects, and whether the new MCP server can be
melted by a floods of calls or approvals. The owner wants numbers, not adjectives, and wants a defect found here to block the release.

## What Changes

- A repeatable load harness under `scripts/load/` (Node, using the repo's own dependencies and the real S3 clients for correctness) and a runner that starts a **throwaway** instance
  from the production Dockerfile image with the live pod's limits, on 127.0.0.1 with a random port, a size-capped scratch volume, `nice`/`ionice`, at most 2 CPU cores and 4 GiB.
- A safety guard that samples the node load average and the Kubernetes API (`kubectl get --raw /healthz`) every 5 s and aborts the run when the 1-minute load exceeds 6 or the API takes longer than 5 s.
- Scenarios (a) baseline, (b) concurrency ramp, (c) connection abuse and rate-limit keying, (d) abusive uploads and disk-full, (e) MCP under load, (f) soak, (g) crash and restart.
- Numeric pass criteria (below) fixed before the first run, evidence under `reports/load/`, a conclusion per question, and manifest recommendations.
- Every real defect found gets a red test first and a fix; an open defect blocks the Jenkins release.

## Capabilities

### New Capabilities
- `load-safety`: how the tests protect the node and the live service.
- `load-baseline-and-ramp`: throughput, latency, knee and resource behaviour under rising concurrency.
- `abuse-resilience`: slow clients, floods, header abuse, spoofed forwarding headers, aborted and oversized uploads, disk-full.
- `mcp-load`: behaviour of the MCP listener under concurrent sessions, floods and large arguments.
- `soak-and-crash`: leak-free steady load, graceful and hard termination under load, data integrity afterwards.

### Modified Capabilities

## Impact

- New: `scripts/load/*`, `reports/load/*`, optional fixes in `backend/src` found by the tests, manifest limit changes in `deploy/k8s/corenty/deployment.yaml` if the numbers demand them.
- No change to the live cluster, no traffic to `<public S3 host>`, no change to other namespaces.
- Out of scope: testing the node's network uplink, testing Traefik/ingress behaviour, multi-replica scaling (lv-s3 is single-replica by design), TLS termination performance.
