#!/usr/bin/env bash
# Rollback rehearsal: data written by 0.3.0 must still be served by the 0.2.0 build (the rollback target).
#  1. start the CURRENT tree (dist) on scratch ports 19100/19101 with a fresh data dir
#  2. through the real S3 API write: plain object with metadata, multipart (md5-N etag), checksummed PUT, copy,
#     conditional create, a sealed (format 1, default) bucket object, a public bucket object
#  3. stop it (graceful), start the 0.2.0 build (${PREV:-/tmp/v020}/dist) on the SAME data dir and the SAME keys
#  4. read everything back with 0.2.0 and compare bytes; report what 0.2.0 cannot see (new metadata is ignored, not an error)
# Own processes only: PIDs are recorded in the data dir and killed by PID. No credential is printed.
set -uo pipefail
PREV=${PREV:-/tmp/v020}
D=/work/.rollback
C=lvs3-dev-node20
REP="${1:-/root/projects/lv-s3-reports/release/rollback-rehearsal.txt}"
log() { echo "$*" | tee -a "$REP"; }
: > "$REP"
docker exec $C rm -rf $D && docker exec $C mkdir -p $D/storage
KEYS="-e DATABASE_PATH=$D/lv-s3.db -e STORAGE_ROOT=$D/storage -e S3_PORT=19100 -e ADMIN_PORT=19101 -e NODE_ENV=production -e TYPEORM_SYNC=false -e ADMIN_BOOTSTRAP_USERNAME=admin -e ADMIN_BOOTSTRAP_PASSWORD=rehearsal-$(openssl rand -hex 8) -e JWT_ACCESS_SECRET=$(openssl rand -hex 32) -e MASTER_ENCRYPTION_KEY=$(openssl rand -hex 32) -e S3_THROTTLE_LIMIT=1000000 -e ADMIN_THROTTLE_LIMIT=1000000"
start() { # $1 = dist dir, $2 = cwd
  docker exec -d -w "$2" $KEYS $C bash -c "echo \$\$ > $D/server.pid && exec node $1/main.js > $D/server-$3.log 2>&1"
  for i in $(seq 1 60); do curl -fsS -m 2 http://127.0.0.1:19101/health >/dev/null 2>&1 && return 0; sleep 1; done
  log "server $3 did not come up"; docker exec $C tail -20 $D/server-$3.log | tee -a "$REP"; return 1
}
stop() { docker exec $C bash -c "kill \$(cat $D/server.pid) 2>/dev/null; rm -f $D/server.pid"; for i in $(seq 1 40); do curl -fsS -m 1 http://127.0.0.1:19101/health >/dev/null 2>&1 || return 0; sleep 0.5; done; }
echo "$KEYS" > /dev/null
log "### phase 1: write with 0.3.0 (current tree)"
start /work/backend/dist /work/backend v030 || exit 1
# the python driver needs the SAME admin password: take it from the env we passed
PW=$(echo "$KEYS" | sed -E 's/.*ADMIN_BOOTSTRAP_PASSWORD=([^ ]+).*/\1/')
printf '%s' "$PW" > /root/.hermes/cache/scratch/rollback-admin.pw; chmod 600 /root/.hermes/cache/scratch/rollback-admin.pw
echo "$KEYS" | sed -E 's/.*JWT_ACCESS_SECRET=([^ ]+).*/\1/' > /dev/null
python3 /root/projects/lv-s3/scripts/interop/rollback_driver.py write 2>&1 | tee -a "$REP"
W=${PIPESTATUS[0]}
stop; log "0.3.0 stopped"
log "### phase 2: read the same data with 0.2.0 (rollback target)"
# NOTE: the secrets must be identical or sealed objects/JWT would differ: re-use the very same KEYS string
start ${PREV:-/tmp/v020}/dist ${PREV:-/tmp/v020} v020 || exit 1
PREV=$PREV python3 /root/projects/lv-s3/scripts/interop/rollback_driver.py read 2>&1 | tee -a "$REP"
R=${PIPESTATUS[0]}
stop; log "0.2.0 stopped"
docker exec $C rm -rf $D; rm -f /root/.hermes/cache/scratch/rollback-admin.pw /root/.hermes/cache/scratch/rollback-state.json
log "write rc=$W read rc=$R"
[ "$W" = 0 ] && [ "$R" = 0 ]
