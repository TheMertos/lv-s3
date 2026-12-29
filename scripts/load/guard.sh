#!/usr/bin/env bash
# Safety guard for load runs. Samples the 1-minute load average and the cluster API health every 5 s and stops ONLY the
# processes and containers listed in the run directory (never a pattern kill).
# Usage: guard.sh <run-dir> [load-threshold=6] [interval-sec=5] [max-seconds=0]
#   <run-dir>/pids        one PID per line (generator processes of this run)
#   <run-dir>/containers  one container name per line
# On abort it writes <run-dir>/ABORTED_BY_GUARD with the reason. Exit 0 = ran to the end or told to stop, 3 = aborted.
set -u
RUN="$1"; THRESH="${2:-6}"; EVERY="${3:-5}"; MAXS="${4:-0}"
KUBECTL="${KUBECTL:-kubectl}"
start=$(date +%s)
abort() {
  echo "$1" > "$RUN/ABORTED_BY_GUARD"
  echo "guard: ABORT: $1" >&2
  [ -f "$RUN/pids" ] && while read -r p; do [ -n "$p" ] && kill -TERM "$p" 2>/dev/null; done < "$RUN/pids"
  [ -f "$RUN/containers" ] && while read -r c; do [ -n "$c" ] && docker stop -t 5 "$c" >/dev/null 2>&1; done < "$RUN/containers"
  exit 3
}
while :; do
  [ -f "$RUN/STOP_GUARD" ] && exit 0
  load=$(cut -d' ' -f1 /proc/loadavg)
  if awk -v l="$load" -v t="$THRESH" 'BEGIN{exit !(l>t)}'; then abort "load average $load > $THRESH"; fi
  t0=$(date +%s.%N)
  if ! timeout 5 $KUBECTL get --raw /healthz >/dev/null 2>&1; then abort "cluster /healthz failed or took more than 5 s"; fi
  t1=$(date +%s.%N)
  echo "$(date -u +%FT%TZ) load=$load healthz=$(awk -v a="$t0" -v b="$t1" 'BEGIN{printf "%.2f", b-a}')s" >> "$RUN/guard.log"
  if [ "$MAXS" -gt 0 ] && [ $(( $(date +%s) - start )) -ge "$MAXS" ]; then exit 0; fi
  sleep "$EVERY"
done
