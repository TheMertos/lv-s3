# Tasks

## 1. Red tests first
- [x] 1.1 e2e: ListObjects v1 (marker, NextMarker, delimiter, encoding-type), v2 start-after/continuation, max-keys 0 (red: `api-compat/red-e2e.txt`, `red-list-engine.txt`)
- [x] 1.2 e2e: GetBucketLocation, x-amz-bucket-region, explicit 501 for unsupported sub-resources (in `test/api-compat.e2e-spec.ts` (red: `api-compat/red-e2e.txt`))
- [x] 1.3 e2e: DeleteObjects normal, Quiet, missing, >1000, per-key IAM, XML bomb, reserved keys (red: `api-compat/red-delete-xml.txt`, `red-e2e.txt`)
- [x] 1.4 unit + e2e: multi-range parser and multipart/byteranges body (`common/multi-range.spec.ts` (red: `api-compat/red-units.txt`))
- [x] 1.5 unit: sealed v2 round trip sizes, tamper, truncate, swap; v1 fixture file written by the 0.2.0 code still readable (`common/sealed-v2.spec.ts`: 28 tests incl. a v1 blob from the unchanged 0.2.0 writer)
- [x] 1.6 unit: ranged read of v2 touches only covering chunks (read counter) (read-counter test in `sealed-v2.spec.ts`)

## 2. Implementation
- [x] 2.1 List v1 + encoding + v2 corrections (`modules/storage/list-engine.ts` (15 unit tests); byte-order sort, keys+prefixes share max-keys)
- [x] 2.2 Location/region header, explicit sub-resource answers (`handleBucketLevel` in `s3.controller.ts`)
- [x] 2.3 Bounded XML parser and DeleteObjects (`common/delete-xml.ts` (21 unit tests, no DTD/entities, 1 MiB, 1000 keys))
- [x] 2.4 `parseRanges`, multipart/byteranges (`common/multi-range.ts`)
- [x] 2.5 Sealed format v2 reader/writer, version dispatch, `AT_REST_FORMAT_VERSION` (`common/sealed-v2.ts`; `AT_REST_FORMAT_VERSION` (default 1, rollback-safe))
- [x] 2.6 Ranged sealed read, reseal command (admin API) (`POST /buckets/:name/maintenance/reseal`, `storage.service.ts` `resealObject`/`resealBucket`; e2e `test/reseal.e2e-spec.ts` 10 tests, red `api-compat/red-reseal.txt`, green `green-reseal-run3.txt`)

## 3. Verification
- [x] 3.1 Full suites green, saved (`release/green-gate-final3.txt`: tsc 0, eslint 0, unit 69 suites / 728 tests, e2e 23 suites / 398 tests)
- [x] 3.2 Mutation checks: skip chunk MAC verify, skip per-key IAM in DeleteObjects (`mutation-api-compat-v2.txt`, `mutation-iam-per-key.txt`; two single-layer survivors in sealed v2 are redundant by design, see design.md; temp-file guards `mutation-temp-files.txt` 5/5)
- [x] 3.3 Real clients: aws s3 ls/rm --recursive/sync --delete, boto3 list_objects + delete_objects, JS SDK, rclone purge, curl multi-range (aws-cli v2 14/14, boto3 18/18, JS SDK 3.1198.0 14/14, rclone v1.76.1 13/13 incl. purge and DeleteObjects, curl + aws-cli v1 15/15 incl. multi-range slices; `release/interop-*-final.txt`, `interop-rclone-rerun.txt`)
- [x] 3.4 Browser: MP4 seeking (range) on a plain and on a sealed v2 bucket (plain: `release/browser/local-media-{chromium,firefox}.txt`; sealed: v1 upload, reseal, v2 on disk, presigned URL, mid-file `bytes=21659648-` answered 206, screenshot looked at: `release/browser/sealed/`, script `scripts/dev/sealed_browser_e2e.sh`)
- [x] 3.5 `openspec validate api-compat --strict` (valid)

## 4. Found during review
- [x] 4.1 Server temp files (`.<name>.lv-s3-<purpose>-<32 hex>.tmp`) are not objects: not listed (S3 v1/v2, admin browser), not readable or writable by key, not a copy source, swept with a folder (red `red-temp-files.txt`, `red-list-hides-temp-files.txt`; green `green-temp-files.txt`; mutations `mutation-temp-files.txt`)
