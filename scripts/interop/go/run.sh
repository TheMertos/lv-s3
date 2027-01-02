#!/usr/bin/env bash
# Runs the Go interop tests (aws-sdk-go-v2 + minio-go) against a scratch lv-s3 on 127.0.0.1:19000.
# Needs LVS3_AK, LVS3_SK (a service account allowed ONLY for $LVS3_BUCKET) and the two bucket names. Never prints secrets.
set -euo pipefail
cd "$(dirname "$0")"
: "${LVS3_AK:?}" "${LVS3_SK:?}" "${LVS3_BUCKET:?}" "${LVS3_OTHER_BUCKET:?}"
[ -f go.mod ] || docker run --rm -v "$PWD":/src -w /src golang:1.26 sh -c '
  go mod init lvs3interop >/dev/null 2>&1 &&
  go get github.com/aws/aws-sdk-go-v2/config github.com/aws/aws-sdk-go-v2/credentials github.com/aws/aws-sdk-go-v2/service/s3 github.com/minio/minio-go/v7 >/dev/null 2>&1 &&
  go mod tidy >/dev/null 2>&1'
docker run --rm --network host -e LVS3_ENDPOINT="${LVS3_ENDPOINT:-http://127.0.0.1:19000}" -e LVS3_AK -e LVS3_SK -e LVS3_BUCKET -e LVS3_OTHER_BUCKET \
  -v "$PWD":/src -w /src golang:1.26 go test -count=1 -v ./...
