#!/usr/bin/env bash
# Phase 0 verification - runs the plan's own "Done when" criteria.
#
# Every check below is copied from the Done-when line of a Phase 0 task in
# Nelabs-Search-Implementation-Plan-v3. Nothing here is a proxy: if a check
# passes, the task's stated criterion is met.
#
# Usage: ./infra/verify-phase0.sh          (database and API must be running)
#
# NOTE: every path is quoted. REPO_ROOT contains a space (the Windows user
# profile name), so an unquoted redirect is "ambiguous" and the command fails
# silently while still looking like it ran.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API="${NS_API:-http://127.0.0.1:8790}"
# curl is a NATIVE Windows binary and cannot write to MSYS-style /c/...
# paths, so the scratch dir is expressed in native C:/... form. Bash
# accepts that form too, so one variable works for both.
TMP="$(cygpath -m "$REPO_ROOT/.data/tmp" 2>/dev/null || printf '%s' "$REPO_ROOT/.data/tmp")"
mkdir -p "$TMP"

pass=0; fail=0
ok()   { printf "  \033[32mPASS\033[0m  %s\n" "$1"; pass=$((pass+1)); }
bad()  { printf "  \033[31mFAIL\033[0m  %s\n" "$1"; [ -n "${2:-}" ] && printf "        %s\n" "${2:0:300}"; fail=$((fail+1)); }
head() { printf "\n\033[1m%s\033[0m\n" "$1"; }

q() { "$REPO_ROOT/infra/local-db.sh" psql -tAc "$1" 2>&1; }

# ------------------------------------------------------------------ 0.3
head "0.3  Postgres + pgvector"
ext=$(q "SELECT extversion FROM pg_extension WHERE extname='vector';")
if [ -n "$ext" ]; then ok "CREATE EXTENSION vector succeeded (v$ext)"; else bad "pgvector not installed" "$ext"; fi

# ------------------------------------------------------------------ 0.4
head "0.4  Migration tooling"
applied=$(q "SELECT count(*) FROM pgmigrations WHERE name='0001_init';")
[ "$applied" = "1" ] && ok "migration 0001_init recorded as applied" || bad "migration not recorded" "$applied"

before=$(q "SELECT count(*) FROM pgmigrations;")
(cd "$REPO_ROOT/server" && npm run migrate >"$TMP/ns_migrate2.log" 2>&1)
after=$(q "SELECT count(*) FROM pgmigrations;")
if [ "$before" = "$after" ]; then
  ok "second run changes nothing (migrations still $after)"
else
  bad "second run applied more migrations" "$before -> $after"
fi

# ------------------------------------------------------------------ 0.5
head "0.5  Schema v1"
tables=$(q "SELECT string_agg(tablename, ',' ORDER BY tablename) FROM pg_tables WHERE schemaname='public' AND tablename IN ('tenants','users','groups','group_members','documents','chunks');")
expected="chunks,documents,group_members,groups,tenants,users"
if [ "$tables" = "$expected" ]; then
  ok "\\dt lists all six tables"
else
  bad "expected six tables" "got: $tables"
fi

q "INSERT INTO tenants (id,name,slug) VALUES ('00000000-0000-0000-0000-0000000000aa','DupTest','duptest') ON CONFLICT (slug) DO NOTHING;" >/dev/null 2>&1
q "INSERT INTO documents (tenant_id,connector,external_id,title) VALUES ('00000000-0000-0000-0000-0000000000aa','test','dup-1','First');" >/dev/null 2>&1
dup_out=$(q "INSERT INTO documents (tenant_id,connector,external_id,title) VALUES ('00000000-0000-0000-0000-0000000000aa','test','dup-1','Second');")
if printf '%s' "$dup_out" | grep -qi "duplicate key"; then
  ok "inserting the same (tenant_id, connector, external_id) twice is rejected"
else
  bad "duplicate insert was NOT rejected" "$dup_out"
fi
q "DELETE FROM documents WHERE tenant_id='00000000-0000-0000-0000-0000000000aa'; DELETE FROM tenants WHERE id='00000000-0000-0000-0000-0000000000aa';" >/dev/null 2>&1

# ------------------------------------------------------------------ 0.6
head "0.6  Seed script"
(cd "$REPO_ROOT/server" && npm run seed >"$TMP/ns_seed1.log" 2>&1)
c1=$(q "SELECT (SELECT count(*) FROM tenants)||'/'||(SELECT count(*) FROM users)||'/'||(SELECT count(*) FROM groups);")
(cd "$REPO_ROOT/server" && npm run seed >"$TMP/ns_seed2.log" 2>&1)
c2=$(q "SELECT (SELECT count(*) FROM tenants)||'/'||(SELECT count(*) FROM users)||'/'||(SELECT count(*) FROM groups);")
if [ "$c1" = "$c2" ]; then
  ok "running seed twice leaves the same row counts (tenants/users/groups = $c2)"
else
  bad "seed is not idempotent" "$c1 -> $c2"
fi

# ------------------------------------------------------------------ 0.12
head "0.12  Ingest worker  (pending -> indexed)"
WATCH="$REPO_ROOT/server/.data/watch"
mkdir -p "$WATCH/Operations/FY27"
cat > "$WATCH/Operations/FY27/Q3_RFQ_Review.md" <<'DOC'
# Q3 RFQ Operations Review

Median turnaround improved to 4.2 days, against a target of 5.0 days.

## Win rate

Win rate held at 38 percent across the quarter, with 12 of 31 RFQs awarded.

## Risks

Two enterprise renewals are exposed to the pricing change in October.
DOC
cat > "$WATCH/README.md" <<'DOC'
# Nelabs Search watched folder

Files placed here are ingested by the filesystem connector.
DOC

(cd "$REPO_ROOT/server" && npm run ingest >"$TMP/ns_ingest.log" 2>&1)
st=$(q "SELECT status FROM documents WHERE external_id='Operations/FY27/Q3_RFQ_Review.md';")
if [ "$st" = "indexed" ]; then
  ok "dropped .md reached status 'indexed'"
else
  bad "document did not reach indexed" "status=$st  $(tail -3 "$TMP/ns_ingest.log" | tr '\n' ' ')"
fi
nch=$(q "SELECT count(*) FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.external_id='Operations/FY27/Q3_RFQ_Review.md';")
[ "${nch:-0}" -gt 0 ] && ok "chunks written ($nch)" || bad "no chunks written"

# ------------------------------------------------------------------ 0.8
head "0.8  Health endpoint"
h=$(curl -s -m 10 -o "$TMP/ns_health.json" -w "%{http_code}" "$API/health")
body=$(cat "$TMP/ns_health.json" 2>/dev/null)
if printf '%s' "$body" | grep -q '"db":"ok"'; then
  ok "GET /health returns db:'ok' with Postgres up (HTTP $h)"
else
  bad "health did not report db:'ok'" "$body"
fi

# ------------------------------------------------------------------ 0.10
head "0.10  Request context"
code=$(curl -s -m 10 -o "$TMP/ns_me401.json" -w "%{http_code}" "$API/api/v1/me")
if [ "$code" = "401" ]; then
  ok "/me with no cookie returns 401 (not 500)"
else
  bad "/me without a session returned $code, expected 401" "$(cat "$TMP/ns_me401.json")"
fi

# ------------------------------------------------------------------ 0.9
head "0.9  OIDC + session"
curl -s -m 10 -c "$TMP/ns_cookies.txt" -o "$TMP/ns_discard.html" -L "$API/auth/login"
me=$(curl -s -m 10 -b "$TMP/ns_cookies.txt" "$API/api/v1/me")
email=$(printf '%s' "$me" | python -c "import sys,json;print(json.load(sys.stdin)['user']['email'])" 2>/dev/null)
tid=$(printf '%s' "$me" | python -c "import sys,json;print(json.load(sys.stdin)['tenant']['id'])" 2>/dev/null)
via=$(printf '%s' "$me" | python -c "import sys,json;print(json.load(sys.stdin)['auth']['via'])" 2>/dev/null)
if [ -n "$email" ] && [ -n "$tid" ]; then
  ok "/me returns email ($email) and tenant id ($tid) via '$via'"
  [ "$via" = "dev" ] && printf "        \033[33mNOTE\033[0m dev-user fallback active - real OIDC needs client id/secret/redirect\n"
else
  bad "/me did not return identity" "$me"
fi

# ------------------------------------------------------------------ 0.13
head "0.13  GET /api/v1/search"
s=$(curl -s -m 10 -b "$TMP/ns_cookies.txt" "$API/api/v1/search?q=turnaround")
n=$(printf '%s' "$s" | python -c "import sys,json;print(len(json.load(sys.stdin)['hits']))" 2>/dev/null)
title=$(printf '%s' "$s" | python -c "import sys,json;h=json.load(sys.stdin)['hits'];print(h[0]['title'] if h else '')" 2>/dev/null)
if [ "${n:-0}" -gt 0 ]; then
  ok "search for 'turnaround' returned $n hit(s); first: $title"
else
  bad "search returned no hits" "$s"
fi

echo
printf "\033[1m%s\033[0m  passed=%d  failed=%d\n" "PHASE 0 VERIFICATION" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
