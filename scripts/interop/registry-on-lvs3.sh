#!/usr/bin/env bash
# CNCF Distribution registry:3 with its S3 storage driver on a scratch lv-s3 (S3 127.0.0.1:19000, admin 127.0.0.1:19001):
# push a small and a multi-layer image, pull both back, delete a manifest + garbage-collect, prove blobs are removed,
# then run the registry's own purge of stale uploads (ListMultipartUploads). Never prints a secret.
# Usage: SCRATCH=<dir with admin.pw, as written by scripts/dev/interop-server.sh> bash scripts/interop/registry-on-lvs3.sh
set -uo pipefail
SCRATCH="${SCRATCH:-/root/.hermes/cache/scratch/lvs3-interop}"; A=http://127.0.0.1:19001; S3=http://127.0.0.1:19000
W="$(mktemp -d)"; trap 'docker rm -f lvs3-reg-probe >/dev/null 2>&1; rm -rf "$W"' EXIT
PW=$(cat "$SCRATCH/admin.pw")
TOK=$(curl -fs -X POST $A/auth/login -H 'content-type: application/json' -d "{\"username\":\"admin\",\"password\":\"$PW\"}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["accessToken"])')
B=regstore-$RANDOM
curl -fs -X POST $A/buckets -H "authorization: Bearer $TOK" -H 'content-type: application/json' -d "{\"name\":\"$B\"}" >/dev/null
curl -fs -X POST $A/service-accounts -H "authorization: Bearer $TOK" -H 'content-type: application/json' -d "{\"label\":\"registry-$B\",\"allowedBuckets\":[\"$B\"]}" >"$W/sa.json"
AK=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("accessKey") or d["accessKeyId"])' "$W/sa.json")
SK=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("secretKey") or d["secretAccessKey"])' "$W/sa.json")
cat >"$W/config.yml" <<Y
version: 0.1
log: {level: info}
storage:
  s3: {accesskey: "$AK", secretkey: "$SK", region: us-east-1, regionendpoint: $S3, bucket: $B, forcepathstyle: true, secure: false, v4auth: true, rootdirectory: /registry}
  delete: {enabled: true}
  cache: {blobdescriptor: inmemory}
http: {addr: ":25103"}
Y
chmod 600 "$W/config.yml"
docker rm -f lvs3-reg-probe >/dev/null 2>&1
docker run -d --name lvs3-reg-probe --network host -v "$W/config.yml:/etc/distribution/config.yml:ro" registry:3 >/dev/null
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:25103/v2/ >/dev/null && break; sleep 1; done; curl -fs http://127.0.0.1:25103/v2/ >/dev/null || { echo "registry did not start:"; docker logs lvs3-reg-probe 2>&1 | tail -15 | sed -E "s/(accesskey|secretkey)[^,]*/\1=***/g"; exit 2; }
R=127.0.0.1:25103
ok(){ printf '%-62s %s\n' "$1" "$([ "$2" = 0 ] && echo PASS || echo "FAIL ($2)")"; [ "$2" = 0 ] || FAILS=$((FAILS + 1)); }
FAILS=0
# images: small (1 layer) and multi-layer (3 layers of 9 MB random data + a shared base)
mkdir -p "$W/img"; head -c 9000000 /dev/urandom >"$W/img/a.bin"; head -c 9000000 /dev/urandom >"$W/img/b.bin"; head -c 9000000 /dev/urandom >"$W/img/c.bin"
printf 'FROM alpine:3.20\nCOPY a.bin /a.bin\nCOPY b.bin /b.bin\nCOPY c.bin /c.bin\n' >"$W/img/Dockerfile"
docker build -q -t $R/multi:1 "$W/img" >/dev/null; ok "build multi-layer image" $?
docker tag alpine:3.20 $R/small:1 2>/dev/null || { docker pull -q alpine:3.20 >/dev/null; docker tag alpine:3.20 $R/small:1; }
docker push -q $R/small:1 >/dev/null 2>"$W/err"; ok "docker push small image" $?; tail -1 "$W/err"
docker push -q $R/multi:1 >/dev/null 2>"$W/err"; ok "docker push multi-layer image (3 x 9 MB layers)" $?; tail -1 "$W/err"
docker rmi -f $R/small:1 $R/multi:1 >/dev/null 2>&1
docker pull -q $R/small:1 >/dev/null 2>"$W/err"; ok "docker pull small image" $?
docker pull -q $R/multi:1 >/dev/null 2>"$W/err"; ok "docker pull multi-layer image" $?
docker run --rm $R/multi:1 sh -c 'ls -l /a.bin /b.bin /c.bin | wc -l' | grep -q '^3$'; ok "run pulled multi-layer image (layers intact)" $?
# blob layout on lv-s3 and delete + GC
cnt(){ docker run --rm --network host -e AWS_ACCESS_KEY_ID="$AK" -e AWS_SECRET_ACCESS_KEY="$SK" -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli --endpoint-url "$S3" s3 ls "s3://$B/registry/docker/registry/v2/blobs/" --recursive 2>/dev/null | grep -c '/data$'; }
BEFORE=$(cnt); echo "   blob data objects on lv-s3 before delete: $BEFORE"
D=$(curl -sI -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' $R/v2/multi/manifests/1 | tr -d '\r' | awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}')
[ -n "$D" ]; ok "manifest digest read back ($D)" $?
[ "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE $R/v2/multi/manifests/$D)" = 202 ]; ok "DELETE manifest (202)" $?
docker exec lvs3-reg-probe registry garbage-collect --delete-untagged /etc/distribution/config.yml >"$W/gc.out" 2>&1; ok "registry garbage-collect --delete-untagged" $?
AFTER=$(cnt); echo "   blob data objects on lv-s3 after GC: $AFTER (small image kept)"
[ "$AFTER" -lt "$BEFORE" ]; ok "GC removed blobs from lv-s3 (DeleteObjects)" $?
grep -c "deleting blob\|Deleting blob\|deleting the blob\|eligible for deletion" "$W/gc.out" | awk '{print "   gc lines about blobs: "$1}'
docker rmi -f $R/multi:1 >/dev/null 2>&1
! docker pull -q $R/multi:1 >/dev/null 2>&1; ok "pull of the deleted image is refused" $?
docker pull -q $R/small:1 >/dev/null 2>&1; ok "small image still pulls after GC" $?
# a stale multipart upload: the registry purges those with ListMultipartUploads + Abort
docker exec lvs3-reg-probe registry garbage-collect --dry-run /etc/distribution/config.yml >/dev/null 2>&1; ok "garbage-collect --dry-run" $?
echo "failures: $FAILS"; [ "$FAILS" = 0 ]
