#!/usr/bin/env bash
# Runs the frontend tests in a scratch copy inside the Node 20 dev container (the host has no frontend node_modules).
# Usage: scripts/dev/frontend-gate.sh <report-file> [vitest args...]
# Syncs /work/frontend/src into /tmp/fe (node_modules stays), regenerates nothing, runs tsc + vitest.
set -u
OUT="${1:-/dev/stdout}"; shift || true
{
  docker exec lvs3-dev-node20 sh -c 'test -d /tmp/fe/node_modules || { echo "run npm ci in /tmp/fe first"; exit 3; }
    rm -rf /tmp/fe/src && cp -r /work/frontend/src /tmp/fe/src && cp /work/frontend/package.json /tmp/fe/package.json
    mkdir -p /tmp/backend/openapi && cp /work/backend/openapi/admin.openapi.json /tmp/backend/openapi/'
  echo "### tsc"; docker exec -w /tmp/fe lvs3-dev-node20 sh -c 'npx tsc --noEmit -p tsconfig.app.json 2>&1 || npx tsc --noEmit 2>&1' | head -30
  echo "### vitest"; docker exec -w /tmp/fe lvs3-dev-node20 npx vitest run "$@" 2>&1 | grep -aE "✓|✗|×|FAIL|Tests|Test Files|Error|expected|received|AssertionError|Unable to find" | head -60
} > "$OUT" 2>&1
cat "$OUT" | tail -60
