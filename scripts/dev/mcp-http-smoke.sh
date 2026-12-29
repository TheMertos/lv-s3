#!/bin/sh
# Runs inside the dev container from /work/backend after `npm run build`: real main process, real HTTP listener, official SDK client.
set -eu
D=$(mktemp -d); mkdir -p $D/s
RO=$(head -c 30 /dev/urandom | od -An -tx1 | tr -d " 
"); AD=$(head -c 30 /dev/urandom | od -An -tx1 | tr -d " 
")
export RO AD
export DATABASE_PATH=$D/db.sqlite STORAGE_ROOT=$D/s TYPEORM_SYNC=true NODE_ENV=test S3_PORT=19000 ADMIN_PORT=19001 MIN_FREE_BYTES=0 ADMIN_BOOTSTRAP_USERNAME=admin \
 JWT_ACCESS_SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d " 
") MASTER_ENCRYPTION_KEY=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d " 
") ADMIN_BOOTSTRAP_PASSWORD=$(head -c 18 /dev/urandom | od -An -tx1 | tr -d " 
") \
 MCP_HTTP_PORT=19100 MCP_TOKENS="ro:read:$RO;ops:admin:$AD"
node dist/main.js >$D/log 2>&1 & PID=$!
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null; rm -rf $D' EXIT
for i in $(seq 1 40); do grep -q "MCP HTTP" $D/log 2>/dev/null && break; sleep 0.5; done
grep "MCP HTTP" $D/log || { cat $D/log; exit 1; }
cp /work/scripts/dev/mcp-sdk-client.mjs ./.smoke-client.mjs; node ./.smoke-client.mjs; rm -f ./.smoke-client.mjs
echo "--- anonymous / wrong token / bad host"
curl -s -o /dev/null -w "no token: %{http_code}\n" -X POST localhost:19100/mcp -H 'Content-Type: application/json' -d '{}'
curl -s -o /dev/null -w "bad host: %{http_code}\n" -X POST 127.0.0.1:19100/mcp -H 'Host: evil.example' -H "Authorization: Bearer $RO" -H 'Content-Type: application/json' -d '{}'
curl -s -o /dev/null -w "S3 port /mcp: %{http_code}\n" -X POST 127.0.0.1:19000/mcp -H 'Content-Type: application/json' -d '{}'
if grep -aF -e "$RO" -e "$AD" $D/log; then echo "TOKEN IN LOG"; exit 1; else echo "no token in process log"; fi
kill -TERM $PID; wait $PID; echo "exit after SIGTERM: $?"
