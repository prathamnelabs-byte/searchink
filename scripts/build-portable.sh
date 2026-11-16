#!/usr/bin/env bash
# Assemble a portable SearchInk folder that runs on a Windows PC with nothing
# installed — no Node, no PostgreSQL, no Python, no ffmpeg.
#
#   bash scripts/build-portable.sh [output-dir]
#
# The result is a folder you can copy to another laptop and double-click.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/dist-portable/SearchInk}"

say() { printf '  %s\n' "$1"; }

echo "building portable bundle -> $OUT"
rm -rf "$OUT"
mkdir -p "$OUT/vendor"

# 1. node runtime — the app must not require an installed Node
NODE_BIN="$(command -v node)"
mkdir -p "$OUT/vendor/node"
cp "$NODE_BIN" "$OUT/vendor/node/node.exe"
say "node $(node -v)"

# 2. portable PostgreSQL + pgvector (already self-contained in the repo)
PG_SRC="$ROOT/.data/pgvenv/Lib/site-packages/pgserver/pginstall"
if [ ! -d "$PG_SRC" ]; then
  echo "ERROR: portable PostgreSQL not found at $PG_SRC" >&2
  echo "       run: bash infra/local-db.sh start" >&2
  exit 1
fi
cp -r "$PG_SRC" "$OUT/vendor/pgsql"
say "postgresql $(du -sh "$OUT/vendor/pgsql" | cut -f1)"

# 3. ffmpeg/ffprobe — optional. The full Windows build is 424 MB, which is far
# too much to carry for thumbnails; the app already falls back to PATH and
# degrades to "no media metadata" when neither is present.
if [ "${BUNDLE_FFMPEG:-0}" = "1" ]; then
  FF_DIR="$(dirname "$(command -v ffmpeg 2>/dev/null || echo /nonexistent)")"
  if [ -f "$FF_DIR/ffmpeg.exe" ]; then
    mkdir -p "$OUT/vendor/ffmpeg"
    cp "$FF_DIR/ffmpeg.exe" "$FF_DIR/ffprobe.exe" "$OUT/vendor/ffmpeg/" 2>/dev/null || true
    say "ffmpeg included"
  fi
else
  say "ffmpeg not bundled (uses PATH if installed; media metadata skipped otherwise)"
fi

# 4. the application
mkdir -p "$OUT/server"
cp -r "$ROOT/server/dist" "$OUT/server/dist"
cp -r "$ROOT/server/node_modules" "$OUT/server/node_modules"
cp "$ROOT/server/package.json" "$OUT/server/package.json"
cp "$ROOT/server/package-lock.json" "$OUT/server/package-lock.json" 2>/dev/null || true
cp "$ROOT/server/.env.example" "$OUT/server/.env.example" 2>/dev/null || true
cp -r "$ROOT/server/migrations" "$OUT/server/migrations"
cp -r "$ROOT/server/scripts" "$OUT/server/scripts"
cp -r "$ROOT/web" "$OUT/web"
say "server + web"

# 6. drop build-time packages — typescript and friends ship nothing at runtime
( cd "$OUT/server" && npm prune --omit=dev --silent >/dev/null 2>&1 || true )
say "pruned dev dependencies"

# 5. launcher
cp "$ROOT/packaging/launcher.mjs" "$OUT/launcher.mjs"
cp "$ROOT/packaging/README-portable.md" "$OUT/README.md"
cat > "$OUT/Start SearchInk.cmd" <<'CMD'
@echo off
chcp 65001 >nul
title SearchInk
cd /d "%~dp0"
"%~dp0vendor\node\node.exe" "%~dp0launcher.mjs"
if errorlevel 1 pause
CMD

echo
echo "done: $OUT"
echo "size: $(du -sh "$OUT" | cut -f1)"
echo
echo "to verify it needs nothing installed, run with a stripped PATH:"
echo "  PATH=/c/Windows/system32 bash -c 'cd \"$OUT\" && ./vendor/node/node.exe launcher.mjs'"
