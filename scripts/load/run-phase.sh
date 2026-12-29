#!/usr/bin/env bash
# Runs one generator phase under the guard, nice -n 10 / ionice -c 3, and records only its own PIDs.
# Usage: run-phase.sh <phase> <target-name> [key=value ...]
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
LOADDIR="${LOADDIR:-/root/.hermes/cache/scratch/lvs3-load}"
phase="$1"; name="$2"; shift 2
RUN="$LOADDIR/$name"
rm -f "$RUN/ABORTED_BY_GUARD" "$RUN/STOP_GUARD" "$RUN/pids"
: > "$RUN/pids"
ulimit -n 65000
"$HERE/guard.sh" "$RUN" "${GUARD_LOAD:-6}" 5 &
GPID=$!
NODE_PATH="${NODE_PATH:-$HERE/../../backend/node_modules}" LOADDIR="$LOADDIR" \
  nice -n 10 ionice -c 3 node "$HERE/gen.cjs" "$phase" "$name" "$@" &
WPID=$!
echo "$WPID" >> "$RUN/pids"
wait "$WPID"; rc=$?
touch "$RUN/STOP_GUARD"; wait "$GPID" 2>/dev/null
if [ -f "$RUN/ABORTED_BY_GUARD" ]; then echo "ABORTED_BY_GUARD: $(cat "$RUN/ABORTED_BY_GUARD")"; exit 3; fi
echo "phase $phase rc=$rc"; exit "$rc"
