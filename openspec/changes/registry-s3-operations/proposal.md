# Proposal

## Why

The CNCF Distribution registry (`registry:3`, S3 storage driver) and Corenty's objstore client want lv-s3 as their
object store. A spike against the old image `themertos/lv-s3:0.1.5` listed CopyObject, UploadPartCopy, DeleteObjects,
ListMultipartUploads, Range and ETag as failing, and crashed with "Transaction is not started yet" under parallel
multipart uploads. Re-running the probe against the current build (0.4.0) shows CopyObject, UploadPartCopy,
DeleteObjects, Range and ETag already work (0.2.0 / 0.3.0). What is really missing on 0.4.0:

- `ListMultipartUploads` (`GET /bucket?uploads`) answers 501; the registry driver purges stale uploads with it.
- The parallel-writer crash is still there: 16 parallel multipart uploads return 500 (`cannot start a transaction
  within a transaction` / `Transaction is not started yet`).
- `x-amz-copy-source` with the whole value percent-encoded (`bucket%2Fkey`, accepted by S3) answers 400.

## What Changes

- Implement `ListMultipartUploads` with prefix, delimiter, key-marker, upload-id-marker, max-uploads, IsTruncated, IAM
  as `s3:ListBucket` (the account's bucket scope applies).
- Serialise `repository.save()/remove()` with the existing per-process SQLite transaction queue (root cause: TypeORM's
  persist executor opens its own transaction on the shared query runner without going through `EntityManager.transaction`).
- Accept `bucket%2Fkey` in `x-amz-copy-source`.
- Add tests that pin the operations the registry uses (AWS SDK v3 over real HTTP) and an S3 coverage table in the docs.

## Capabilities

### New Capabilities
- `copy-source-encoding`: copy source accepted with a percent-encoded separator.
- `multipart-listing`: list open multipart uploads of a bucket.
- `sqlite-write-serialisation`: every persisted write on the shared SQLite connection runs in its own turn.

### Modified Capabilities

- (none; the copy-source spelling is new capability `copy-source-encoding`)

## Impact

`storage format unchanged` (no migration, no sidecar change): rollback to 0.4.0 needs no data step.
