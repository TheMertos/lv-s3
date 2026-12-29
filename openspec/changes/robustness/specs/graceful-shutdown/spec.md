# Spec Delta

## Purpose
A rollout or restart does not cut transfers that are already running, and Kubernetes stops sending new ones first.

## ADDED Requirements

### Requirement: Drain sequence
On SIGTERM/SIGINT the server SHALL immediately fail readiness, stop accepting new connections, let in-flight requests finish for up to `SHUTDOWN_GRACE_MS` (default 25000), then close remaining sockets and exit 0.

#### Scenario: Download in flight
- **WHEN** a 20 MiB download is running when SIGTERM arrives and finishes within the grace time
- **THEN** the client receives every byte

#### Scenario: Upload in flight
- **WHEN** an upload is running when SIGTERM arrives
- **THEN** it completes and is published before exit

#### Scenario: Grace exceeded
- **WHEN** a transfer outlives the grace period
- **THEN** its socket is closed and its temp file is removed

### Requirement: Keep-alive connections
Idle keep-alive connections MUST be closed at shutdown start and responses sent during the drain SHALL carry `Connection: close`.

#### Scenario: Idle socket
- **WHEN** an idle keep-alive connection exists
- **THEN** it is closed immediately

### Requirement: Kubernetes alignment
The deployment manifest SHALL set `terminationGracePeriodSeconds` larger than `SHUTDOWN_GRACE_MS` and a `preStop` sleep so endpoint removal propagates before the signal.

#### Scenario: Manifest
- **WHEN** deploy/k8s/corenty/deployment.yaml is rendered
- **THEN** the grace period is at least 40 seconds and a preStop hook exists
