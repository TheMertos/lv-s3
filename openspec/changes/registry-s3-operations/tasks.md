# Tasks

## 1. Red tests first
- [x] 1.1 Probe of the current build against the spike's operation list (AWS CLI + SDK): only ListMultipartUploads, parallel crash, `%2F` copy source fail (`release/probe-0.4.0.txt`)
- [x] 1.2 e2e with the AWS SDK v3 over real HTTP: `test/registry-ops.e2e-spec.ts` (28 tests), red `release/red-registry-ops.txt`
- [x] 1.3 unit: `config/sqlite-transactions.spec.ts` (deterministic save()/transaction() window), `common/multipart-listing.spec.ts`

## 2. Implementation
- [x] 2.1 `EntityPersistExecutor.execute` in the SQLite transaction queue
- [x] 2.2 `ListMultipartUploads` (service, controller, IAM mapping)
- [x] 2.3 `%2F` copy source

## 3. Verification
- [x] 3.1 gate.sh green (`release/green-gate.txt`: tsc 0, eslint 0, unit 87 suites / 1065 tests, e2e 28 suites / 459 tests)
- [x] 3.2 mutation checks: 13 mutants, 13 killed (`release/mutation-registry-s3-operations.txt`)
- [x] 3.3 aws-sdk-go-v2 + minio-go (`release/interop-go.txt`), registry:3 push/pull small and 3-layer image, manifest delete, garbage-collect removes blobs (12 to 3 data objects), dry-run (`release/interop-registry.txt`, 13/13), 1 GiB multipart upload/download byte-equal, Range in the middle, server peak RSS 221 MB (`release/stream-1gb.txt`)
- [x] 3.4 `openspec validate registry-s3-operations --strict`
- [x] 3.5 Rollback: storage format untouched, no migration; no rollback rehearsal needed
