#!/usr/bin/env bash
# Deploys a digest-pinned lv-s3 image to the Corenty namespace ONLY (cdn.corenty.com).
#   bash deploy/k8s/corenty/deploy.sh sha256:<digest>          # backup, apply, wait, rollback on failure
#   DRY_RUN=1 bash deploy/k8s/corenty/deploy.sh sha256:<digest> # render only
# Env: BACKUP_DIR (default /root/backups), KUBECTL (default kubectl), TIMEOUT (rollout seconds, default 240).
# Never deletes the Secret lvs3-secrets (the master key encrypts stored data) or the PVC lvs3-data. One replica, strategy Recreate:
# expect a few seconds without an S3 endpoint while the pod is replaced. Prints no secret.
set -euo pipefail
NS=corenty
DEP=lvs3
DIGEST="${1:?usage: deploy.sh sha256:<64 hex>}"
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "not a sha256 digest: $DIGEST" >&2; exit 2; }
K="${KUBECTL:-kubectl}"
BACKUP_DIR="${BACKUP_DIR:-/root/backups}"
HERE="$(cd "$(dirname "$0")" && pwd)"
NEW="localhost:32000/corenty/lv-s3@${DIGEST}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cp "$HERE/deployment.yaml" "$tmp/"
sed -E "s#digest: sha256:[0-9a-f]{64}#digest: ${DIGEST}#" "$HERE/kustomization.yaml" > "$tmp/kustomization.yaml"
$K kustomize "$tmp" > "$tmp/rendered.yaml"
grep -q "image: ${NEW}\$" "$tmp/rendered.yaml" || { echo "rendered manifest does not pin ${NEW}" >&2; exit 2; }
# only one object, in the right namespace
[ "$(grep -c '^kind:' "$tmp/rendered.yaml")" = 1 ] && grep -q '^  namespace: corenty$' "$tmp/rendered.yaml" || { echo "unexpected render" >&2; exit 2; }
if [ "${DRY_RUN:-0}" = 1 ]; then cat "$tmp/rendered.yaml"; exit 0; fi

PREV="$($K -n $NS get deploy $DEP -o jsonpath='{.spec.template.spec.containers[0].image}')"
PREV_ID="$($K -n $NS get pods -l app=lvs3 -o jsonpath='{.items[0].status.containerStatuses[0].imageID}' 2>/dev/null || true)"
echo "previous image: ${PREV} (${PREV_ID})"

# 1. backup of /data (database + objects) from the running pod
mkdir -p "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
BK="$BACKUP_DIR/lvs3-${TS}.tgz"
$K -n $NS exec deploy/$DEP -- tar czf - -C /data . > "$BK"
chmod 600 "$BK"
n="$(tar tzf "$BK" | wc -l)"
[ "$n" -gt 3 ] || { echo "backup looks empty ($n entries)" >&2; exit 1; }
echo "backup: $BK ($(stat -c %s "$BK") bytes, $n entries)"

# 2. rollback line
RB="$BACKUP_DIR/lvs3-${TS}.rollback.txt"
{
  echo "# roll back lv-s3 in namespace corenty to the image that ran before ${TS}"
  echo "kubectl -n $NS set image deploy/$DEP lvs3=${PREV} && kubectl -n $NS rollout status deploy/$DEP"
  echo "# previous image id: ${PREV_ID}"
  echo "# data backup: ${BK}"
} > "$RB"
cat "$RB"

# 3. apply + wait (auto rollback when the pod does not become ready)
echo "apply start $(date -u +%H:%M:%S)"
$K apply -f "$tmp/rendered.yaml"
if ! $K -n $NS rollout status deploy/$DEP --timeout="${TIMEOUT:-240}s"; then
  echo "rollout failed, rolling back to ${PREV}" >&2
  $K -n $NS set image deploy/$DEP lvs3="${PREV}"
  $K -n $NS rollout status deploy/$DEP --timeout=240s || true
  exit 1
fi
echo "ready $(date -u +%H:%M:%S)"
$K -n $NS get pods -l app=lvs3 -o wide
