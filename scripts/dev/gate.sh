#!/usr/bin/env bash
# Full backend gate inside the Node 20 dev container (same Node major as Jenkins): typecheck, lint, unit, e2e.
# Usage: scripts/dev/gate.sh <report-file>
set -u
OUT="${1:-/dev/stdout}"
{
  echo "### tsc";   docker exec -w /work/backend ${DEV_CTR:-lvs3-dev-node20} npx tsc --noEmit -p tsconfig.json 2>&1 | head -30; echo "tsc rc=${PIPESTATUS[0]}"
  echo "### eslint"; docker exec -w /work/backend ${DEV_CTR:-lvs3-dev-node20} npx eslint "{src,apps,libs,test}/**/*.ts" 2>&1 | tail -30; echo "eslint rc=${PIPESTATUS[0]}"
  echo "### unit";  docker exec -w /work/backend ${DEV_CTR:-lvs3-dev-node20} npx jest --ci 2>&1 | grep -aE "✕|Tests:|Test Suites:|FAIL"
  echo "### e2e";   docker exec -w /work/backend ${DEV_CTR:-lvs3-dev-node20} npx jest --ci --config test/jest-e2e.json 2>&1 | grep -aE "✕|●.*›|Tests:|Test Suites:|FAIL|Unhandled|Expected|Received|thrown|Timeout|ECONN|EADDR"
} > "$OUT" 2>&1
cat "$OUT" | tail -40
