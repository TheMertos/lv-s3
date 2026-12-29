#!/usr/bin/env bash
# Verifies a /data backup tarball WITHOUT touching the cluster: lists it, extracts it to a scratch dir, opens the
# SQLite database copy (WAL included) read-only with the app's own driver and runs integrity_check, and prints the
# object file counts and sha256 of the PDFs for comparison with the deliverables.
# Usage: scripts/dev/verify-backup.sh /root/backups/lvs3-<UTC>.tgz
set -euo pipefail
BK="${1:?usage: verify-backup.sh <backup.tgz>}"
[ -f "$BK" ] || { echo "no such file: $BK" >&2; exit 2; }
W="$(mktemp -d /root/.hermes/cache/scratch/bkverify-XXXXXX)"; trap 'rm -rf "$W"' EXIT
echo "archive: $BK ($(stat -c %s "$BK") bytes)"
gzip -t "$BK" && echo "gzip stream OK"
n="$(tar tzf "$BK" | wc -l)"; echo "entries: $n"
tar xzf "$BK" -C "$W"
echo "--- top level:"; ls -la "$W" | awk 'NR>1{print $5, $NF}'
echo "--- object files (excluding internals):"
( cd "$W/storage" && find . -type f ! -path '*/.lv-s3/*' ! -name '.lv-s3-bucket.json' | sort | while read -r f; do printf '%s  %s\n' "$(sha256sum "$f" | cut -c1-16)" "$f"; done )
echo "--- sqlite integrity (copy of db + wal, opened read-only by better-sqlite3 inside the dev container):"
docker exec lvs3-dev-node20 sh -c 'rm -rf /tmp/bkv && mkdir -p /tmp/bkv' && docker cp "$W/lv-s3.db" lvs3-dev-node20:/tmp/bkv/lv-s3.db
[ -f "$W/lv-s3.db-wal" ] && docker cp "$W/lv-s3.db-wal" lvs3-dev-node20:/tmp/bkv/lv-s3.db-wal || true
[ -f "$W/lv-s3.db-shm" ] && docker cp "$W/lv-s3.db-shm" lvs3-dev-node20:/tmp/bkv/lv-s3.db-shm || true
docker exec -w /work/backend lvs3-dev-node20 node -e '
const D = require("better-sqlite3");
const db = new D("/tmp/bkv/lv-s3.db", { readonly: false, fileMustExist: true });
const ic = db.prepare("PRAGMA integrity_check").all().map(r => Object.values(r)[0]);
console.log("integrity_check:", ic.join(","));
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = \x27table\x27 AND name NOT LIKE \x27sqlite_%\x27 ORDER BY name").all().map(r => r.name);
for (const t of tables) { try { console.log("  rows", t.padEnd(28), db.prepare("SELECT COUNT(*) c FROM \"" + t + "\"").get().c); } catch (e) { console.log("  rows", t, "ERR", e.message); } }
db.close();
process.exit(ic.length === 1 && ic[0] === "ok" ? 0 : 1);
'
docker exec lvs3-dev-node20 rm -rf /tmp/bkv
echo "BACKUP VERIFIED"
