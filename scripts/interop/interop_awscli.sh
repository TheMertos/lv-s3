#!/usr/bin/env bash
# Real aws-cli v2 interop against a scratch lv-s3 with DEFAULT settings (default checksum behaviour).
# Usage: interop_awscli.sh <endpoint> [ca-bundle]    credentials from the environment (creds.env); nothing secret is printed.
set -u
EP="$1"; CA="${2:-}"
AWS="${AWS_BIN:-/root/projects/lv-s3-reports/tools/bin/aws}"
W="$(mktemp -d /root/.hermes/cache/scratch/awscli-XXXXXX)"
trap 'rm -rf "$W"' EXIT
export AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true
CAARG=(); [ -n "$CA" ] && CAARG=(--ca-bundle "$CA")
a() { "$AWS" --endpoint-url "$EP" "${CAARG[@]}" "$@"; }
B=interop-private; pass=0; fail=0
ck() { if [ "$1" = ok ]; then pass=$((pass+1)); echo "PASS $2"; else fail=$((fail+1)); echo "FAIL $2 :: ${3:-}"; fi; }
echo "$("$AWS" --version 2>&1) endpoint $EP"

head -c 1500000 /dev/urandom > "$W/small.bin"
head -c 40000000 /dev/urandom > "$W/big.bin"            # 40 MB: multipart (default threshold 8 MB)
mkdir -p "$W/tree/sub"; for i in 1 2 3; do head -c 20000 /dev/urandom > "$W/tree/f$i.dat"; done; echo hi > "$W/tree/sub/ünï cödé.txt"

a s3 cp "$W/small.bin" s3://$B/cli/small.bin >/dev/null 2>"$W/err" && ck ok "cp upload (default checksum)" || ck bad "cp upload" "$(head -c 200 "$W/err")"
a s3 cp s3://$B/cli/small.bin "$W/small.dl" >/dev/null 2>&1; cmp -s "$W/small.bin" "$W/small.dl" && ck ok "cp download byte-identical" || ck bad "cp download"

a s3 cp "$W/big.bin" s3://$B/cli/big.bin >/dev/null 2>"$W/err" && ck ok "cp 40 MB (multipart)" || ck bad "cp multipart" "$(head -c 200 "$W/err")"
a s3 cp s3://$B/cli/big.bin "$W/big.dl" >/dev/null 2>&1; cmp -s "$W/big.bin" "$W/big.dl" && ck ok "multipart download byte-identical" || ck bad "multipart download"
etag="$(a s3api head-object --bucket $B --key cli/big.bin --query ETag --output text 2>/dev/null)"
case "$etag" in *-5*|*-5\"*) ck ok "multipart ETag has -N suffix" ;; *) ck bad "multipart ETag" "$etag" ;; esac

a s3 sync "$W/tree" s3://$B/cli/tree/ >/dev/null 2>"$W/err" && ck ok "sync up (unicode + spaces in key)" || ck bad "sync up" "$(head -c 200 "$W/err")"
mkdir -p "$W/back"; a s3 sync s3://$B/cli/tree/ "$W/back" >/dev/null 2>&1; diff -r "$W/tree" "$W/back" >/dev/null && ck ok "sync down identical" || ck bad "sync down"
a s3 ls s3://$B/cli/tree/ --recursive 2>/dev/null | grep -q "ünï cödé" && ck ok "ls shows unicode key" || ck bad "ls unicode"

a s3 cp s3://$B/cli/small.bin s3://$B/cli/copy.bin >/dev/null 2>"$W/err" && ck ok "cp server-side copy" || ck bad "server-side copy (CopyObject: object-metadata change)" "$(head -c 160 "$W/err")"
a s3 mv s3://$B/cli/copy.bin s3://$B/cli/moved.bin >/dev/null 2>"$W/err" && ck ok "mv (copy+delete)" || ck bad "mv (CopyObject: object-metadata change)" "$(head -c 160 "$W/err")"

a s3 rm s3://$B/cli/ --recursive >/dev/null 2>"$W/err" && ck ok "rm --recursive (DeleteObjects: api-compat change)" || ck bad "rm --recursive" "$(head -c 160 "$W/err")"
n="$(a s3 ls s3://$B/cli/ --recursive 2>/dev/null | wc -l)"; [ "$n" = 0 ] && ck ok "bucket prefix empty after rm" || ck bad "rm left $n objects"

u="$(a s3 presign s3://$B/cli/small.bin --expires-in 604800 2>/dev/null)"
echo "x" | a s3 cp - s3://$B/cli/presign.txt >/dev/null 2>&1
u="$(a s3 presign s3://$B/cli/presign.txt --expires-in 604800 2>/dev/null)"
case "$u" in *X-Amz-Algorithm=AWS4-HMAC-SHA256*) ck ok "presign is SigV4 (7 days)";; *) ck bad "presign not SigV4" ;; esac
CURLCA=(); [ -n "$CA" ] && CURLCA=(--cacert "$CA")
[ "$(curl -s "${CURLCA[@]}" -o /dev/null -w '%{http_code}' "$u")" = 200 ] && ck ok "presigned URL (7 days) fetches with curl" || ck bad "presigned URL fetch"
a s3 rm s3://$B/cli/presign.txt >/dev/null 2>&1

echo; echo "$pass/$((pass+fail)) checks passed"
[ "$fail" = 0 ]
