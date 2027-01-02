#!/usr/bin/env bash
# Starts a scratch lv-s3 (own DB + storage under /tmp-free scratch dir) in the Node 20 dev container for interop tests.
# Ports: S3 19000, admin 19001 (host network). Records the container-side PID in $SCRATCH/server.pid.
# No credential is printed or stored: the bootstrap admin password is generated per run and kept only in the process env.
set -euo pipefail
SCRATCH="${SCRATCH:-/root/.hermes/cache/scratch/lvs3-interop}"
mkdir -p "$SCRATCH"
# stop only the server this script started earlier (recorded PID), never by name pattern
if docker exec ${DEV_CTR:-lvs3-dev-node20} test -f /work/.interop/server.pid 2>/dev/null; then
  docker exec ${DEV_CTR:-lvs3-dev-node20} bash -c 'kill "$(cat /work/.interop/server.pid)" 2>/dev/null || true; rm -f /work/.interop/server.pid'
  # the server drains in-flight requests before it exits (graceful shutdown): wait until its port is free
  for i in $(seq 1 60); do
    curl -fsS -m 1 http://127.0.0.1:19001/health >/dev/null 2>&1 || break
    sleep 0.5
  done
fi
# fresh data every run (after the old server is gone, so its PID file is still readable above)
docker exec ${DEV_CTR:-lvs3-dev-node20} rm -rf /work/.interop
if curl -fsS -m 2 http://127.0.0.1:19001/health >/dev/null 2>&1; then
  echo "port 19001 is still in use by a server this script did not start; stop it first" >&2; exit 2
fi
docker exec -w /work/backend ${DEV_CTR:-lvs3-dev-node20} bash -c "npx nest build >/dev/null 2>&1 && echo built"
PW="$(openssl rand -hex 16)"
docker exec -d -w /work/backend \
  -e NODE_ENV=production -e TYPEORM_SYNC=false \
  -e DATABASE_PATH=/work/.interop/lv-s3.db -e STORAGE_ROOT=/work/.interop/storage \
  -e S3_PORT=19000 -e ADMIN_PORT=19001 \
  -e ADMIN_BOOTSTRAP_USERNAME=admin -e ADMIN_BOOTSTRAP_PASSWORD="$PW" \
  -e JWT_ACCESS_SECRET="$(openssl rand -hex 32)" -e MASTER_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e S3_THROTTLE_LIMIT=1000000 -e ADMIN_THROTTLE_LIMIT=1000000 -e TRUST_PROXY=1 \
  ${DEV_CTR:-lvs3-dev-node20} bash -c "mkdir -p /work/.interop/storage && echo \$\$ > /work/.interop/server.pid && exec node dist/main.js > /work/.interop/server.log 2>&1"
printf '%s' "$PW" > "$SCRATCH/admin.pw"; chmod 600 "$SCRATCH/admin.pw"
for i in $(seq 1 60); do
  if curl -fsS -m 2 http://127.0.0.1:19001/health >/dev/null 2>&1; then echo "up after ${i}s"; exit 0; fi
  sleep 1
done
echo "server did not come up"; docker exec ${DEV_CTR:-lvs3-dev-node20} tail -30 /work/.interop/server.log; exit 1
