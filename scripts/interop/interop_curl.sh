#!/usr/bin/env bash
# curl --aws-sigv4 interop plus aws-cli v1 (python) against a scratch lv-s3. Credentials come from the environment.
# Usage: interop_curl.sh <endpoint>
set -u
EP="$1"
B=interop-private; pass=0; fail=0
ck() { if [ "$1" = ok ]; then pass=$((pass+1)); echo "PASS $2"; else fail=$((fail+1)); echo "FAIL $2 :: ${3:-}"; fi; }
W="$(mktemp -d /root/.hermes/cache/scratch/curl-XXXXXX)"; trap 'rm -rf "$W"' EXIT
echo "$(curl --version | head -1)"
cs() { curl -s --aws-sigv4 "aws:amz:us-east-1:s3" --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" "$@"; }
code() { cs -o /dev/null -w '%{http_code}' "$@"; }

printf 'curl sigv4 payload' > "$W/p.txt"
[ "$(code -X PUT --data-binary @"$W/p.txt" -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' "$EP/$B/curl/p.txt")" = 200 ] && ck ok "PUT with curl --aws-sigv4" || ck bad "PUT"
[ "$(cs "$EP/$B/curl/p.txt")" = "curl sigv4 payload" ] && ck ok "GET body equals what was PUT" || ck bad "GET body"
[ "$(code -I "$EP/$B/curl/p.txt")" = 200 ] && ck ok "HEAD" || ck bad "HEAD"
[ "$(cs -H 'Range: bytes=5-9' "$EP/$B/curl/p.txt")" = "sigv4" ] && ck ok "Range bytes=5-9" || ck bad "Range"
[ "$(code -H 'Range: bytes=5-9' "$EP/$B/curl/p.txt")" = 206 ] && ck ok "Range answers 206" || ck bad "Range status"
[ "$(code "$EP/$B/curl/missing.txt")" = 404 ] && ck ok "missing key 404" || ck bad "404"

# multi-range: multipart/byteranges
ct="$(cs -D - -o "$W/mr" -H 'Range: bytes=0-3,10-13' "$EP/$B/curl/p.txt" | tr -d '\r' | grep -i '^content-type:')"
case "$ct" in *multipart/byteranges*) ck ok "multi-range answers multipart/byteranges";; *) ck bad "multi-range" "$ct";; esac
python3 - "$W/mr" <<'PY' && ck ok "multi-range parts hold the exact slices with correct Content-Range" || ck bad "multi-range parts"
import re, sys
body = open(sys.argv[1], "rb").read()
src = b"curl sigv4 payload"
parts = re.findall(rb"Content-Range: bytes (\d+)-(\d+)/(\d+)\r\n\r\n(.*?)\r\n--", body, re.S | re.I)
want = [(0, 3), (10, 13)]
assert len(parts) == 2, f"{len(parts)} parts"
for (a, b, total, data), (wa, wb) in zip(parts, want):
    assert (int(a), int(b), int(total)) == (wa, wb, len(src)), (a, b, total)
    assert data == src[wa:wb + 1], (data, src[wa:wb + 1])
PY

# conditional write
[ "$(code -X PUT --data-binary @"$W/p.txt" -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' -H 'If-None-Match: *' "$EP/$B/curl/p.txt")" = 412 ] && ck ok "If-None-Match:* on existing key -> 412" || ck bad "conditional write"

# unauthenticated access is refused
[ "$(curl -s -o /dev/null -w '%{http_code}' "$EP/$B/curl/p.txt")" = 403 ] && ck ok "anonymous GET of a private object -> 403" || ck bad "anon GET"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data x "$EP/$B/curl/anon.txt")" = 403 ] && ck ok "anonymous PUT -> 403" || ck bad "anon PUT"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$EP/$B/")" = 403 ] && ck ok "anonymous bucket listing -> 403" || ck bad "anon list"

# wrong secret
[ "$(curl -s -o /dev/null -w '%{http_code}' --aws-sigv4 'aws:amz:us-east-1:s3' --user "$AWS_ACCESS_KEY_ID:wrongsecretwrongsecretwrongsecret00000" "$EP/$B/curl/p.txt")" = 403 ] && ck ok "wrong secret -> 403" || ck bad "wrong secret"

# aws-cli v1 (python) with default settings
AWS1=/root/projects/lv-s3-reports/tools/venv/bin/aws
if [ -x "$AWS1" ]; then
  echo "$($AWS1 --version 2>&1 | head -1)"
  export AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true
  v1() { "$AWS1" --endpoint-url "$EP" "$@"; }
  head -c 600000 /dev/urandom > "$W/v1.bin"
  v1 s3 cp "$W/v1.bin" "s3://$B/curl/v1.bin" >/dev/null 2>&1 && v1 s3 cp "s3://$B/curl/v1.bin" "$W/v1.dl" >/dev/null 2>&1 && cmp -s "$W/v1.bin" "$W/v1.dl" && ck ok "aws-cli v1: cp up and down byte-identical" || ck bad "aws-cli v1 cp"
  v1 s3 rm "s3://$B/curl/" --recursive >/dev/null 2>&1; [ "$(v1 s3 ls "s3://$B/curl/" --recursive 2>/dev/null | wc -l)" = 0 ] && ck ok "aws-cli v1: rm --recursive (DeleteObjects)" || ck bad "aws-cli v1 rm"
else
  echo "aws-cli v1 not installed: skipped"
fi

echo; echo "$pass/$((pass+fail)) checks passed"
[ "$fail" = 0 ]
