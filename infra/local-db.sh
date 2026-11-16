#!/usr/bin/env bash
# Local development database for Nelabs Search.
#
# Starts a self-contained PostgreSQL (with pgvector) that ships inside the
# pgserver Python package, on a FIXED port, so DATABASE_URL is stable.
#
# No admin rights, no system service, nothing installed outside this repo:
# everything lives under .data/ and is removed by `stop` + deleting that folder.
#
#   ./infra/local-db.sh start|stop|status|psql|reset
#
# Task 0.3 wants "a reachable database with the extension"; this is the
# development instance. Production uses the Netcup VPS (Appendix C).
#
# NOTE ON PATHS: the PostgreSQL binaries are native Windows programs and cannot
# resolve MSYS-style /c/... paths, so every path handed to them is converted
# with cygpath -m (which yields C:/Users/... forward-slash native form).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${NS_PG_PORT:-5433}"
DB_NAME="nelabs_search"
DB_USER="search_user"
DB_PASS="search_dev_pw"

# MSYS paths, for bash builtins (test -d, mkdir, rm)
PG_BIN="$REPO_ROOT/.data/pgvenv/Lib/site-packages/pgserver/pginstall/bin"
PGDATA="$REPO_ROOT/.data/pgdata"
LOGFILE="$REPO_ROOT/.data/postgres.log"

# Native paths, for the PostgreSQL binaries
to_native() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1"; }
PG_BIN_N="$(to_native "$PG_BIN")"
PGDATA_N="$(to_native "$PGDATA")"
LOGFILE_N="$(to_native "$LOGFILE")"

PG_CTL="$PG_BIN_N/pg_ctl.exe"
[ -f "$PG_CTL" ] || PG_CTL="$PG_BIN_N/pg_ctl"

export PGPASSWORD="$DB_PASS"

if [ ! -f "$PG_CTL" ]; then
  echo "PostgreSQL binaries not found under $PG_BIN_N" >&2
  echo "Run: cd .data && uv venv pgvenv && . pgvenv/Scripts/activate && uv pip install pgserver" >&2
  exit 1
fi

running() { "$PG_CTL" -D "$PGDATA_N" status >/dev/null 2>&1; }

psql_pg() {
  "$PG_BIN_N/psql.exe" -h 127.0.0.1 -p "$PORT" -U postgres -d postgres "$@"
}
psql_db() {
  "$PG_BIN_N/psql.exe" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB_NAME" "$@"
}

case "${1:-start}" in
  start)
    if running; then
      echo "already running on port $PORT"
    else
      if [ ! -d "$PGDATA" ]; then
        echo "initialising cluster in $PGDATA"
        # trust auth: local development only, bound to loopback.
        "$PG_BIN_N/initdb.exe" -D "$PGDATA_N" -U postgres -A trust -E UTF8 >/dev/null
      fi
      echo "starting postgres on port $PORT"
      "$PG_CTL" -D "$PGDATA_N" -l "$LOGFILE_N" \
        -o "-p $PORT -c listen_addresses=127.0.0.1" start >/dev/null
      sleep 2
    fi

    # Idempotent database + role provisioning.
    psql_pg -tAc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'" | grep -q 1 || \
      psql_pg -c "CREATE ROLE $DB_USER LOGIN PASSWORD '$DB_PASS';" >/dev/null

    psql_pg -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1 || \
      psql_pg -c "CREATE DATABASE $DB_NAME OWNER $DB_USER;" >/dev/null

    echo
    echo "DATABASE_URL=postgres://$DB_USER:$DB_PASS@127.0.0.1:$PORT/$DB_NAME"
    ;;

  stop)
    if running; then
      "$PG_CTL" -D "$PGDATA_N" stop -m fast >/dev/null && echo "stopped"
    else
      echo "not running"
    fi
    ;;

  status)
    if running; then
      psql_db -tAc "SELECT 'postgres: '||substring(version() from 'PostgreSQL [0-9.]+');"
      psql_db -tAc "SELECT 'pgvector: '||coalesce(installed_version,'NOT INSTALLED')
                      FROM pg_available_extensions WHERE name='vector';"
      psql_db -tAc "SELECT 'extension in db: '||coalesce((SELECT extversion FROM pg_extension WHERE extname='vector'),'not created yet');"
    else
      echo "not running"
      exit 1
    fi
    ;;

  psql)
    shift
    psql_db "$@"
    ;;

  reset)
    "$0" stop || true
    rm -rf "$PGDATA"
    echo "cluster removed; run start to rebuild"
    ;;

  *)
    echo "usage: $0 start|stop|status|psql|reset" >&2
    exit 2
    ;;
esac
