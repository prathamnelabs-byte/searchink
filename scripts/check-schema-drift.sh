#!/usr/bin/env bash
# Compare a freshly migrated database against the development database.
#
# Anything present in dev but absent from a fresh migration run is schema drift:
# it works on this machine and breaks on every new install.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PSQL="$ROOT/infra/local-db.sh"

q() { "$PSQL" psql -t -A -c "$1" 2>/dev/null; }

echo "creating a scratch database from migrations only"
q "DROP DATABASE IF EXISTS drift_check" >/dev/null
q "CREATE DATABASE drift_check" >/dev/null

( cd "$ROOT/server" && DATABASE_URL="postgres://search_user:search_dev_pw@127.0.0.1:5433/drift_check" \
  node node_modules/node-pg-migrate/bin/node-pg-migrate.js -m migrations up >/dev/null 2>&1 )

cols() {
  q "SELECT table_name||'.'||column_name FROM information_schema.columns
     WHERE table_schema='public' AND table_catalog='$1'
     ORDER BY 1"
}

cols nelabs_search > "$ROOT/.data/dev-cols.txt"
cols drift_check  > "$ROOT/.data/fresh-cols.txt"

echo
echo "=== in dev but MISSING from a fresh install ==="
comm -23 "$ROOT/.data/dev-cols.txt" "$ROOT/.data/fresh-cols.txt" | head -40
echo
echo "=== in a fresh install but not in dev (harmless, usually) ==="
comm -13 "$ROOT/.data/dev-cols.txt" "$ROOT/.data/fresh-cols.txt" | head -20
echo

q "DROP DATABASE IF EXISTS drift_check" >/dev/null
echo "scratch database removed"
