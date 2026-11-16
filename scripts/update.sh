#!/usr/bin/env bash
# Update an installed SearchInk without re-transferring anything by hand.
#
# Order matters on Windows: the running process holds native DLLs inside
# node_modules (sharp/libvips), so npm ci cannot replace them while it runs —
# it fails with EPERM and can leave node_modules half-populated. So the service
# is stopped first, and a trap restarts whatever build is on disk if a later
# step fails, so the engine is never left down.
#
#   bash scripts/update.sh              # from a checkout: pull if possible, rebuild
#   bash scripts/update.sh new.tar.gz   # from an archive someone sent
#
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

step() { printf '\n=== %s ===\n' "$1"; }
PORT=8790

port_pid() {
  netstat -ano 2>/dev/null | grep LISTENING | grep ":$PORT " | awk '{print $5}' | head -1
}

stop_server() {
  local pid; pid="$(port_pid)"
  if [ -n "${pid:-}" ]; then
    echo "stopping pid $pid"
    taskkill /PID "$pid" /F >/dev/null 2>&1 || kill "$pid" 2>/dev/null || true
    sleep 3
  fi
}

start_server() {
  # cwd matters: .env and .data/objects are resolved relative to the server dir.
  ( cd "$ROOT/server" && nohup node dist/index.js > "$ROOT/../searchink.log" 2>&1 & )
  sleep 9
}

health() {
  node -e "
fetch('http://127.0.0.1:$PORT/health')
  .then(r => r.json())
  .then(j => { console.log(JSON.stringify(j)); process.exit(j.status === 'ok' ? 0 : 1); })
  .catch(e => { console.error('health check failed:', e.message); process.exit(1); });
"
}

# If anything below fails after the stop, bring the on-disk build back up.
trap 'echo; echo "update failed — restarting the existing build so the engine is not left down"; start_server; health || echo "WARNING: existing build did not come back healthy"' EXIT

if [ "${1:-}" != "" ]; then
  step "unpacking $1"
  tar -xzf "$1" -C "$ROOT" || exit 1
fi

if [ -d .git ] && git rev-parse --abbrev-ref '@{upstream}' >/dev/null 2>&1; then
  step "pulling"
  git pull --ff-only || exit 1
else
  step "pulling"
  echo "no upstream branch — using the code already on disk"
fi

step "stopping the server"
stop_server

step "installing dependencies"
( cd server && npm ci ) || exit 1

step "migrating"
( cd server && npm run migrate ) || exit 1

step "building"
( cd server && npm run build ) || exit 1

step "starting"
trap - EXIT
start_server

step "health"
if health; then
  echo
  echo "updated. open http://127.0.0.1:$PORT"
else
  echo
  echo "started, but the health check failed — see $ROOT/../searchink.log"
  exit 1
fi
