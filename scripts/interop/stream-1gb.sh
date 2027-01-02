#!/usr/bin/env bash
# 1 GiB object through a scratch lv-s3 (127.0.0.1:19000): multipart upload and download with the AWS CLI, byte-equal check,
# a Range read in the middle, and the server's peak resident memory (VmHWM) read from /proc inside the dev container.
# The memory claim: peak RSS stays far below the object size (streaming, no buffering of the object).
# Usage: DEV_CTR=<container> AK=... SK=... BUCKET=... bash scripts/interop/stream-1gb.sh   (keys from the environment, never printed)
set -uo pipefail
: "${AK:?}" "${SK:?}" "${BUCKET:?}"; DEV_CTR="${DEV_CTR:-lvs3-dev-node20}"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
PID=$(docker exec "$DEV_CTR" cat /work/.interop/server.pid)
hwm(){ docker exec "$DEV_CTR" awk '/VmHWM/{print int($2/1024)}' /proc/$PID/status; }
rss(){ docker exec "$DEV_CTR" awk '/VmRSS/{print int($2/1024)}' /proc/$PID/status; }
aws(){ docker run --rm --network host -v "$W":/w -w /w -e AWS_ACCESS_KEY_ID="$AK" -e AWS_SECRET_ACCESS_KEY="$SK" -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli --endpoint-url http://127.0.0.1:19000 "$@"; }
head -c 1073741824 /dev/urandom >"$W/big.bin"; sha=$(sha256sum "$W/big.bin" | cut -d' ' -f1)
echo "server RSS before: $(rss) MB (peak so far $(hwm) MB)"
t0=$(date +%s); aws s3 cp big.bin "s3://$BUCKET/stream/big.bin" --only-show-errors; echo "upload rc=$? in $(( $(date +%s) - t0 )) s; peak RSS $(hwm) MB"
rm -f "$W/big.bin"
t0=$(date +%s); aws s3 cp "s3://$BUCKET/stream/big.bin" got.bin --only-show-errors; echo "download rc=$? in $(( $(date +%s) - t0 )) s; peak RSS $(hwm) MB"
[ "$(sha256sum "$W/got.bin" | cut -d' ' -f1)" = "$sha" ] && echo "sha256 of the 1 GiB download: equal" || echo "sha256 MISMATCH"
aws s3api get-object --bucket "$BUCKET" --key stream/big.bin --range bytes=536870912-536870975 r.bin >/dev/null && { [ "$(stat -c %s "$W/r.bin")" = 64 ] && [ "$(dd if="$W/got.bin" bs=1 skip=536870912 count=64 2>/dev/null | sha256sum | cut -d' ' -f1)" = "$(sha256sum "$W/r.bin" | cut -d' ' -f1)" ] && echo "Range read in the middle: 64 bytes, equal"; }
aws s3 rm "s3://$BUCKET/stream/big.bin" --only-show-errors
PEAK=$(hwm); echo "server peak RSS over the whole run: $PEAK MB (object: 1024 MB)"; [ "$PEAK" -lt 512 ]
