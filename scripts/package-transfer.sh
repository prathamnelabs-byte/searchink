#!/usr/bin/env bash
# Build a portable copy of SearchInk for another laptop.
#
# Includes code only. Excludes everything that belongs to the person who built it:
# their .env (Google secret, session key), their index, their linked WhatsApp
# session, and node_modules (rebuilt on the target machine).
#
#   bash scripts/package-transfer.sh [output.zip]
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/../SearchInk-transfer-$(date +%Y%m%d).tar.gz}"

cd "$ROOT"

EXCLUDE=(
  --exclude='./server/node_modules'
  --exclude='./server/.data'
  --exclude='./server/dist'
  --exclude='./server/.env'
  --exclude='./node_modules'
  --exclude='./.git'
  --exclude='./server/whatsapp-bridge/auth'
  --exclude='./server/whatsapp-bridge/node_modules'
  --exclude='*.log'
  --exclude='./server/qr.png'
  --exclude='./server/test_*.py'
)

tar -czf "$OUT" "${EXCLUDE[@]}" \
  server/src server/scripts server/migrations server/test \
  server/package.json server/package-lock.json server/tsconfig.json server/.env.example \
  web infra docs scripts README.md

echo "wrote $OUT"
echo "size: $(du -h "$OUT" | cut -f1)"
echo
echo "contents:"
tar -tzf "$OUT" | wc -l | xargs echo "  files:"
echo "  secrets included: $(tar -tzf "$OUT" | grep -cE '(^|/)\.env$' || true)"
