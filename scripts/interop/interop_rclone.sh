#!/usr/bin/env bash
# Real rclone interop against a scratch lv-s3. Credentials come from the environment (creds.env); nothing secret is printed.
# Usage: interop_rclone.sh <endpoint>
set -u
EP="$1"
RCLONE="${RCLONE_BIN:-$(ls /root/projects/lv-s3-reports/tools/rclone-x/*/rclone 2>/dev/null | head -1)}"
"$RCLONE" version >/dev/null 2>&1 || { echo "rclone binary is not runnable: $RCLONE" >&2; exit 2; }
W="$(mktemp -d /root/.hermes/cache/scratch/rclone-XXXXXX)"
trap 'rm -rf "$W"' EXIT
export RCLONE_CONFIG=/dev/null RCLONE_CONFIG_LVS3_TYPE=s3 RCLONE_CONFIG_LVS3_PROVIDER=Other RCLONE_CONFIG_LVS3_ENDPOINT="$EP"
export RCLONE_CONFIG_LVS3_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" RCLONE_CONFIG_LVS3_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY"
export RCLONE_CONFIG_LVS3_REGION=us-east-1 RCLONE_CONFIG_LVS3_FORCE_PATH_STYLE=true
B=interop-private; R="lvs3:$B/rclone"; pass=0; fail=0
ck() { if [ "$1" = ok ]; then pass=$((pass+1)); echo "PASS $2"; else fail=$((fail+1)); echo "FAIL $2 :: ${3:-}"; fi; }
echo "$("$RCLONE" version | head -1) endpoint $EP"

mkdir -p "$W/src/sub" "$W/src/ünï cödé"
head -c 3000000 /dev/urandom > "$W/src/a.bin"
head -c 40000000 /dev/urandom > "$W/src/big.bin"      # above rclone's default 200M cutoff? no: forces chunked via --s3-upload-cutoff below
echo "hello" > "$W/src/sub/b.txt"
echo "unicode" > "$W/src/ünï cödé/ü.txt"
echo "plus+and%20space and#hash" > "$W/src/odd+name %20 #1.txt"

"$RCLONE" sync "$W/src" "$R" --s3-upload-cutoff 8M --s3-chunk-size 8M --transfers 4 >"$W/out" 2>&1 && ck ok "sync up (multipart above 8M, unicode, plus, percent, hash in names)" || ck bad "sync up" "$(tail -3 "$W/out" | cut -c1-200)"
"$RCLONE" check "$W/src" "$R" --one-way >"$W/out" 2>&1 && ck ok "check: remote equals local (sizes and hashes)" || ck bad "check" "$(tail -3 "$W/out" | cut -c1-200)"
mkdir -p "$W/back"; "$RCLONE" sync "$R" "$W/back" >"$W/out" 2>&1; diff -r "$W/src" "$W/back" >/dev/null && ck ok "sync down byte-identical" || ck bad "sync down"
"$RCLONE" lsf "$R" -R 2>/dev/null | grep -q "ünï cödé/ü.txt" && ck ok "lsf lists the unicode key" || ck bad "lsf unicode"
"$RCLONE" lsf "$R" -R 2>/dev/null | grep -qF "odd+name %20 #1.txt" && ck ok "lsf lists plus/percent/hash key unchanged" || ck bad "lsf odd key"

"$RCLONE" copyto "$R/a.bin" "$R/copied.bin" >"$W/out" 2>&1 && ck ok "server-side copyto" || ck bad "copyto" "$(tail -2 "$W/out" | cut -c1-200)"
"$RCLONE" moveto "$R/copied.bin" "$R/moved.bin" >"$W/out" 2>&1 && ck ok "server-side moveto" || ck bad "moveto" "$(tail -2 "$W/out" | cut -c1-200)"
"$RCLONE" cat "$R/moved.bin" 2>/dev/null | cmp -s - "$W/src/a.bin" && ck ok "moved object byte-identical" || ck bad "moved content"

"$RCLONE" cat --offset 1000 --count 500 "$R/big.bin" 2>/dev/null | cmp -s - <(tail -c +1001 "$W/src/big.bin" | head -c 500) && ck ok "ranged read (offset/count)" || ck bad "ranged read"
"$RCLONE" delete "$R" --include "sub/**" >"$W/out" 2>&1 && ck ok "delete with filter (DeleteObjects)" || ck bad "delete filter" "$(tail -2 "$W/out" | cut -c1-200)"
L="$("$RCLONE" lsf "$R" -R 2>"$W/lsf.err")"; rc=$?
if [ $rc -eq 0 ] && echo "$L" | grep -q "^a.bin$" && ! echo "$L" | grep -q "^sub/b.txt"; then ck ok "filtered files are gone, the others remain (listing succeeded)"; else ck bad "filtered delete" "rc=$rc"; fi
"$RCLONE" purge "$R" >"$W/out" 2>&1 && ck ok "purge (list + multi-delete)" || ck bad "purge" "$(tail -2 "$W/out" | cut -c1-200)"
L="$("$RCLONE" lsf "$R" -R 2>"$W/lsf.err")"; rc=$?
if [ $rc -eq 0 ]; then n="$(printf '%s' "$L" | grep -c .)"; [ "$n" = 0 ] && ck ok "prefix empty after purge (listing succeeded, rc=0)" || ck bad "purge left $n entries" "$L"
elif grep -qi "directory not found" "$W/lsf.err"; then ck ok "prefix gone after purge (directory not found)"
else ck bad "listing after purge failed" "rc=$rc $(head -c 160 "$W/lsf.err")"; fi

echo; echo "$pass/$((pass+fail)) checks passed"
[ "$fail" = 0 ]
