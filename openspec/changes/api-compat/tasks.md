# Tasks

## 1. Red tests first
- [ ] 1.1 e2e: ListObjects v1 (marker, NextMarker, delimiter, encoding-type), v2 start-after/continuation, max-keys 0
- [ ] 1.2 e2e: GetBucketLocation, x-amz-bucket-region, explicit 501 for unsupported sub-resources
- [ ] 1.3 e2e: DeleteObjects normal, Quiet, missing, >1000, per-key IAM, XML bomb, reserved keys
- [ ] 1.4 unit + e2e: multi-range parser and multipart/byteranges body
- [ ] 1.5 unit: sealed v2 round trip sizes, tamper, truncate, swap; v1 fixture file written by the 0.2.0 code still readable
- [ ] 1.6 unit: ranged read of v2 touches only covering chunks (read counter)

## 2. Implementation
- [ ] 2.1 List v1 + encoding + v2 corrections
- [ ] 2.2 Location/region header, explicit sub-resource answers
- [ ] 2.3 Bounded XML parser and DeleteObjects
- [ ] 2.4 `parseRanges`, multipart/byteranges
- [ ] 2.5 Sealed format v2 reader/writer, version dispatch, `AT_REST_FORMAT_VERSION`
- [ ] 2.6 Ranged sealed read, reseal command (admin API)

## 3. Verification
- [ ] 3.1 Full suites green, saved
- [ ] 3.2 Mutation checks: skip chunk MAC verify, skip per-key IAM in DeleteObjects
- [ ] 3.3 Real clients: aws s3 ls/rm --recursive/sync --delete, boto3 list_objects + delete_objects, JS SDK, rclone purge, curl multi-range
- [ ] 3.4 Browser: MP4 seeking (range) on a plain and on a sealed v2 bucket
- [ ] 3.5 `openspec validate api-compat --strict`
