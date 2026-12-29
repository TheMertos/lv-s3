#!/usr/bin/env bash
# Throwaway load target: a container from the production image on 127.0.0.1 (random ports), data on a size-capped
# loopback ext4 volume, memory/CPU like the live pod. Never targets the live service.
# Usage:
#   run-target.sh start <name> <volume-MiB> [VAR=value ...]    extra container env (e.g. TRUST_PROXY=1)
#   run-target.sh stop  <name>
#   run-target.sh env   <name>                                  prints non-secret target info
# State lives in $LOADDIR/<name>/ (image file, mount, target.env with generated secrets: scratch only, mode 600).
set -euo pipefail
LOADDIR="${LOADDIR:-/root/.hermes/cache/scratch/lvs3-load}"
IMAGE="${IMAGE:-lvs3-load:0.4.0}"
cmd="$1"; name="$2"; D="$LOADDIR/$name"; C="lvs3-load-$name"
rand() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

case "$cmd" in
start)
  size="$3"; shift 3
  [ ! -e "$D" ] || { echo "$D exists: stop it first" >&2; exit 1; }
  mkdir -p "$D/mnt"; chmod 700 "$D"
  truncate -s "${size}M" "$D/vol.img"; mkfs.ext4 -q -F "$D/vol.img"
  mount -o loop "$D/vol.img" "$D/mnt"
  # data dir must not be a live path
  case "$(readlink -f "$D/mnt")" in /var/lib/rancher*|/var/snap/microk8s*|/data*) echo "refusing: live-looking path" >&2; exit 1;; esac
  ADMINPW="$(rand 18)"; JWT="$(rand 24)"; MK="$(rand 32)"
  freeport() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
  s3p=$(freeport); adp=$(freeport); mcp=$(freeport)
  docker run -d --name "$C" --memory 1g --memory-swap 1g --cpus 2 \
    -p 127.0.0.1:$s3p:9000 -p 127.0.0.1:$adp:9001 -p 127.0.0.1:$mcp:9100 \
    -v "$D/mnt:/data" \
    -e NODE_ENV=production -e TYPEORM_SYNC=false -e DATABASE_PATH=/data/lv-s3.db -e STORAGE_ROOT=/data/storage \
    -e ADMIN_PORT=9001 -e S3_PORT=9000 -e LIFECYCLE_RUNNER_ENABLED=true -e S3_THROTTLE_LIMIT=60000 -e S3_THROTTLE_TTL_MS=60000 \
    -e SHUTDOWN_GRACE_MS=25000 -e SHUTDOWN_NOTICE_MS=3000 \
    -e ADMIN_BOOTSTRAP_USERNAME=admin -e ADMIN_BOOTSTRAP_PASSWORD="$ADMINPW" -e JWT_ACCESS_SECRET="$JWT" -e MASTER_ENCRYPTION_KEY="$MK" \
    -e MCP_HTTP_PORT=9100 -e MCP_HTTP_HOST=0.0.0.0 -e MCP_TOKENS="load-ro:read:$(rand 24);load-ad:admin:$(rand 24)" \
    -e MCP_ALLOWED_HOSTS="127.0.0.1:$mcp" \
    "$@" "$IMAGE" >/dev/null
  MT="$(docker inspect "$C" --format '{{range .Config.Env}}{{println .}}{{end}}' | grep '^MCP_TOKENS=' | cut -d= -f2-)"
  umask 077
  cat > "$D/target.env" <<EOF
LOAD_HOST=127.0.0.1
LOAD_S3_PORT=$s3p
LOAD_ADMIN_PORT=$adp
LOAD_MCP_PORT=$mcp
LOAD_ADMIN_PASSWORD=$ADMINPW
LOAD_MCP_TOKENS=$MT
LOAD_CONTAINER=$C
LOAD_MOUNT=$D/mnt
EOF
  echo "$C" >> "$D/containers"
  for i in $(seq 1 60); do curl -s -o /dev/null -m 2 "http://127.0.0.1:$adp/health/ready" && break; sleep 1; done
  echo "target $C: s3=127.0.0.1:$s3p admin=127.0.0.1:$adp mcp=127.0.0.1:$mcp volume=${size}MiB memory=$(docker inspect "$C" --format '{{.HostConfig.Memory}}') nanocpus=$(docker inspect "$C" --format '{{.HostConfig.NanoCpus}}')"
  ;;
stop)
  docker rm -f "$C" >/dev/null 2>&1 || true
  mountpoint -q "$D/mnt" && umount "$D/mnt"
  rm -rf "$D"
  echo "stopped $C, volume removed"
  ;;
env)
  grep -v PASSWORD "$D/target.env" | grep -v TOKENS
  ;;
*) echo "usage: $0 start|stop|env <name> ..." >&2; exit 2;;
esac
