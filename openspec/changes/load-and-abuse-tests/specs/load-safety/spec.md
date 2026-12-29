# Spec Delta

## Purpose
A load test can never harm the node or the live service it is measuring a copy of.

## ADDED Requirements

### Requirement: Isolated target
Every run SHALL target a throwaway container started from the production image, listening on 127.0.0.1 on a random port, with its own scratch data directory on a size-capped volume, and MUST NOT send a request to `<public S3 host>`, to the live `lvs3` service or to any cluster address.

#### Scenario: Target check
- **WHEN** the runner starts
- **THEN** it prints the target address, asserts it is loopback and refuses to run when the address or the data directory points at a live path

### Requirement: Resource caps equal to the live pod
The container SHALL run with the memory limit of the live pod (read with `kubectl get`, 1 GiB), CPU capped at 2 cores, memory never above 4 GiB, and the load generator MUST run under `nice -n 10` and `ionice -c 3`.

#### Scenario: Limits applied
- **WHEN** the container is started
- **THEN** `docker inspect` shows `Memory` equal to the live limit and `NanoCpus` at most 2e9

### Requirement: Automatic abort
A guard SHALL sample `uptime` and `kubectl get --raw /healthz` every 5 seconds and MUST stop the load and the container when the 1-minute load average exceeds 6 or a health call takes longer than 5 seconds or fails.

#### Scenario: Load limit
- **WHEN** the guard sees a 1-minute load average of 6.5
- **THEN** all load processes are stopped within 10 seconds and the run is marked `ABORTED_BY_GUARD`

#### Scenario: Guard proof
- **WHEN** the guard is run with a threshold of 0.01
- **THEN** it aborts a trivial run, proving it works

### Requirement: Own processes only
The runner SHALL record the PIDs and container ids it starts and stop only those, never using pattern-based kills.

#### Scenario: Cleanup
- **WHEN** a run ends or aborts
- **THEN** the container, the scratch volume and the generator processes are gone and `docker ps` shows nothing of the run
