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
- [ ] 2.6 Ranged sealed read, reseal command (admin API)

## 3. Verification
- [ ] 3.1 Full suites green, saved
- [ ] 3.2 Mutation checks: skip chunk MAC verify, skip per-key IAM in DeleteObjects
- [ ] 3.3 Real clients: aws s3 ls/rm --recursive/sync --delete, boto3 list_objects + delete_objects, JS SDK, rclone purge, curl multi-range
- [ ] 3.4 Browser: MP4 seeking (range) on a plain and on a sealed v2 bucket
- [ ] 3.5 `openspec validate api-compat --strict`
