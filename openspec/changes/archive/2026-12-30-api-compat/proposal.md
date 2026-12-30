# Proposal

## Why

Several standard S3 calls answer `404 NoSuchBucket` or `501`: ListObjects v1 (old SDKs, `aws s3 ls` fallback, s3cmd), `DeleteObjects`
(used by `aws s3 rm --recursive`, `rclone purge`, `aws s3 sync --delete` in batches of 1000), `GetBucketLocation` (SDK region
discovery), and HeadBucket returns no region header. Multi-range requests return the whole object, and Range on an encrypt-at-rest object
decrypts and MAC-verifies from byte 0 on every request, which makes video seeking in sealed buckets cost O(file).

## What Changes

- `GET /bucket` (ListObjects v1: `marker`, `NextMarker`, `encoding-type=url`) and `encoding-type=url` for v2; `fetch-owner`, `start-after` vs `continuation-token` correct.
- `POST /bucket?delete` (DeleteObjects: XML body, `Quiet`, per-key `Error`, 1000 key limit, `Content-MD5` or checksum required as in S3 but tolerated when absent).
- `GET /bucket?location` (GetBucketLocation), `x-amz-bucket-region` on HeadBucket and on 301/404 bucket errors.
- Multi-range `Range: bytes=a-b,c-d` -> `206 multipart/byteranges` (bounded: max 16 ranges, overlapping/too many ranges fall back to 200).
- Sealed objects get a new at-rest format version 2 with per-chunk MACs and a seekable AES-CTR counter; version 1 objects stay readable forever and are migrated lazily (rewrite on next overwrite or by an admin/maintenance command), never in place at startup.

## Capabilities

### New Capabilities
- `bucket-listing`: ListObjects v1/v2 behaviour, encoding, markers, location.
- `bulk-delete`: DeleteObjects.
- `range-requests`: single and multi range responses on plain and sealed objects.
- `sealed-object-format`: on-disk format of encrypt-at-rest objects and its compatibility rules.

### Modified Capabilities

## Impact

- `s3.controller.ts` (routing by query flag), `list-objects.util.ts`, `common/http-object.ts`, `common/object-at-rest.ts`, `storage.service.ts`, `iam-s3-action.ts` (DeleteObjects = `s3:DeleteObject` per key).
- Sealed format v2 is written only for new objects; 0.2.0 cannot read v2 objects (`isSealedBlobPrefix` checks version 1) - this is the one forward-incompatible element, so v2 writing is behind `AT_REST_WRITE_VERSION` (default 1 until the final switch, see design) to keep the 0.2.0 rollback line valid.
