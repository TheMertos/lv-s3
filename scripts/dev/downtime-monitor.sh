#!/usr/bin/env bash
# Measures the outage window of a rollout from OUTSIDE: probes https://cdn.corenty.com (the public PDF, HEAD) once per
# 0.5 s and logs every state change with a UTC timestamp. Stops after the file STOP exists (or MAX seconds).
# Usage: downtime-monitor.sh <logfile> <stopfile> [max-seconds]
# Own process only: the caller records its PID and stops it by PID.
set -u
LOG="${1:?logfile}"; STOP="${2:?stopfile}"; MAX="${3:-900}"
URL="${URL:-https://cdn.corenty.com/corenty-public/qstp/Corenty_QSTP-Accelerate_PitchDeck.pdf}"
: > "$LOG"
prev=""; start=$(date +%s); t_down=""
while [ ! -e "$STOP" ] && [ $(( $(date +%s) - start )) -lt "$MAX" ]; do
  now=$(date -u +%H:%M:%S.%3N)
  code=$(curl -s -m 4 -o /dev/null -I -w '%{http_code}' "$URL" 2>/dev/null || echo 000)
  [ -z "$code" ] && code=000
  if [ "$code" != "$prev" ]; then
    echo "$now  $code" >> "$LOG"
    prev="$code"
  fi
  sleep 0.5
done
echo "$(date -u +%H:%M:%S.%3N)  monitor stopped (last state $prev)" >> "$LOG"
