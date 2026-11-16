#!/usr/bin/env bash
# Phase 2 verification - runs the plan's own "Done when" criteria.
#
# Needs the API running and the database seeded. Signs in as two different
# accounts to exercise tasks 2.3, 2.5 and 2.7.
set -uo pipefail

BASE="${BASE:-http://127.0.0.1:8790}"
T=".data/tmp"
mkdir -p "$T"

USER_A="prathamnelabs@gmail.com"   # Operations group only
USER_B="priya@nelabs.example"      # Engineering group only
TENANT="fac4e324-b11e-4545-9c18-d30722396588"

passed=0
failed=0

head() { printf '\n%s\n' "$1"; }
ok()   { passed=$((passed + 1)); printf '  PASS  %s\n' "$1"; }
bad()  { failed=$((failed + 1)); printf '  FAIL  %s\n' "$1"; [ -n "${2:-}" ] && printf '        %s\n' "$(printf '%s' "$2" | head -c 400)"; }

psql_ro() { ./infra/local-db.sh psql -tAc "$1"; }

# The expression arrives in the environment, so bash never parses it and inner
# single quotes are safe. Callers pass it double-quoted.
jq_py() {
  JQPY="$1" python -c 'import json,os,sys; d=json.load(sys.stdin); print(eval(os.environ["JQPY"]))'
}

# Volatile fields are dropped so two responses can be compared as "the same
# bytes" from the caller's point of view.
cat > "$T/strip.py" <<'PYEOF'
import json, sys
d = json.load(sys.stdin)
for k in ("trace_id", "took_ms", "diagnostics"):
    d.pop(k, None)
print(json.dumps(d, sort_keys=True))
PYEOF

login() {
  local email="$1" jar="$T/jar_${1%%@*}.txt"
  curl -s -m 10 -c "$jar" -o /dev/null -L "$BASE/auth/login?as=$email"
  printf '%s' "$jar"
}

ask() { # ask <jar> <query> [extra]
  local jar="$1" q="$2" extra="${3:-}"
  curl -s -m 40 -b "$jar" --get --data-urlencode "q=$q" ${extra:+--data-urlencode "$extra"} "$BASE/api/v1/search"
}

echo "==================================================================="
echo " PHASE 2 VERIFICATION - permissions"
echo "==================================================================="

# ------------------------------------------------------------------ 2.1
head "2.1  acl_entries - a document can carry two rows and both are honoured"
rows=$(psql_ro "SELECT count(*) FROM acl_entries a JOIN documents d ON d.id=a.document_id WHERE d.path LIKE '%Q3_RFQ_Review.md';")
if [ "${rows:-0}" -ge 2 ]; then
  ok "Q3_RFQ_Review carries $rows acl rows (a group and a named user)"
else
  bad "expected 2+ acl rows on Q3_RFQ_Review, got ${rows:-0}"
fi
kinds=$(psql_ro "SELECT string_agg(DISTINCT split_part(principal,':',1), '+' ORDER BY split_part(principal,':',1)) FROM acl_entries a JOIN documents d ON d.id=a.document_id WHERE d.path LIKE '%Q3_RFQ_Review.md';")
if [ "$kinds" = "group+user" ]; then
  ok "and they are different principal kinds ($kinds)"
else
  bad "expected group+user principal kinds, got '$kinds'"
fi

# ------------------------------------------------------------------ 2.2
head "2.2  source permissions map to principals, not a blanket tenant row"
g=$(psql_ro "SELECT count(*) FROM acl_entries WHERE principal LIKE 'group:%';")
tn=$(psql_ro "SELECT count(*) FROM acl_entries WHERE principal LIKE 'tenant:%';")
if [ "${g:-0}" -gt "${tn:-0}" ]; then
  ok "group rows ($g) outnumber tenant rows ($tn) - sharing is per group, not blanket"
else
  bad "expected more group rows than tenant rows, got group=$g tenant=$tn"
fi
cov=$(psql_ro "SELECT count(*) FROM documents d WHERE EXISTS (SELECT 1 FROM acl_entries a WHERE a.document_id=d.id);")
tot=$(psql_ro "SELECT count(*) FROM documents;")
if [ "${cov:-0}" -lt "${tot:-0}" ]; then
  ok "$cov of $tot documents have an ACL - the rest are restricted (fail closed)"
else
  bad "expected at least one restricted document, all $tot are covered"
fi
restricted=$(psql_ro "SELECT string_agg(d.path, ', ') FROM documents d WHERE NOT EXISTS (SELECT 1 FROM acl_entries a WHERE a.document_id=d.id);")
ok "restricted: ${restricted:-none}"

# ------------------------------------------------------------------ 2.3
head "2.3  principal set - your user, your groups, your tenant, nothing else"
jarA=$(login "$USER_A")
me=$(curl -s -m 10 -b "$jarA" "$BASE/api/v1/me")
n=$(printf '%s' "$me" | jq_py "len(d.get('principals') or [])")
if [ "${n:-0}" -eq 3 ]; then
  ok "the set has exactly 3 principals (user + 1 group + tenant)"
else
  bad "expected 3 principals, got ${n:-0}" "$me"
fi
shapes=$(printf '%s' "$me" | jq_py "'+'.join(sorted({p.split(':')[0] for p in d.get('principals') or []}))")
if [ "$shapes" = "group+tenant+user" ]; then
  ok "and they are exactly user + group + tenant"
else
  bad "unexpected principal shapes: $shapes" "$me"
fi
other=$(printf '%s' "$me" | jq_py "any('25341743' in p for p in (d.get('principals') or []))")
if [ "$other" = "False" ]; then
  ok "and contain no other user's id"
else
  bad "the set contains another user's id" "$me"
fi

# ------------------------------------------------------------------ 2.4
head "2.4  row-level security - a query with no tenant filter"
rls=$(cd server && node -e "
require('dotenv/config');
const pg = require('pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const who = await c.query('SELECT current_user cu, (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) su');
  const bare = await c.query('SELECT count(*)::int n FROM documents');
  await c.query('BEGIN');
  await c.query(\"SELECT set_config('app.tenant_id','$TENANT',true)\");
  const scoped = await c.query('SELECT count(*)::int n FROM documents');
  await c.query('COMMIT');
  console.log(JSON.stringify({ cu: who.rows[0].cu, su: who.rows[0].su, bare: bare.rows[0].n, scoped: scoped.rows[0].n }));
  await c.end();
})().catch(e => { console.log(JSON.stringify({ error: e.message })); });
" 2>/dev/null | tail -1)
su=$(printf '%s' "$rls" | jq_py "d.get('su')")
bare=$(printf '%s' "$rls" | jq_py "d.get('bare')")
scoped=$(printf '%s' "$rls" | jq_py "d.get('scoped')")
if [ "$su" = "False" ]; then
  ok "the application role is not a superuser, so RLS is not bypassed"
else
  bad "the application connects as a superuser - RLS would be inert" "$rls"
fi
if [ "${bare:-1}" = "0" ] && [ "${scoped:-0}" -gt 0 ]; then
  ok "no tenant set returns $bare rows; tenant set returns $scoped (fail closed)"
else
  bad "expected 0 unscoped and >0 scoped, got bare=$bare scoped=$scoped" "$rls"
fi

# ------------------------------------------------------------------ 2.5
head "2.5  the access predicate is inside the retrieval arms"
la=$(ask "$jarA" "latency" "debug=true")
hits=$(printf '%s' "$la" | jq_py "len(d.get('hits') or [])")
armids=$(printf '%s' "$la" | jq_py "len((d.get('diagnostics') or {}).get('arm_hits',{}).get('lexical',[]))")
if [ "${hits:-1}" = "0" ] && [ "${armids:-1}" = "0" ]; then
  ok "an Engineering-only query returns nothing for an Operations user, at the arm level"
else
  bad "expected 0 hits and 0 arm rows, got hits=$hits arm=$armids" "$la"
fi
jarB=$(login "$USER_B")
lb=$(ask "$jarB" "latency")
hb=$(printf '%s' "$lb" | jq_py "len(d.get('hits') or [])")
if [ "${hb:-0}" -gt 0 ]; then
  ok "the same query returns $hb hit(s) for the Engineering user"
else
  bad "the Engineering user got nothing for their own documents" "$lb"
fi

# ------------------------------------------------------------------ 2.6
head "2.6  audit_log - a row per search with the user id and a query hash"
before=$(psql_ro "SELECT count(*) FROM audit_log;")
ask "$jarA" "turnaround" > /dev/null
after=$(psql_ro "SELECT count(*) FROM audit_log;")
if [ "${after:-0}" -gt "${before:-0}" ]; then
  ok "a search wrote an audit row ($before -> $after)"
else
  bad "no audit row appeared ($before -> $after)"
fi
last=$(psql_ro "SELECT action||'|'||coalesce(user_id::text,'-')||'|'||coalesce(query_hash,'-') FROM audit_log ORDER BY id DESC LIMIT 1;")
act=$(printf '%s' "$last" | cut -d'|' -f1)
uid=$(printf '%s' "$last" | cut -d'|' -f2)
qh=$(printf '%s' "$last" | cut -d'|' -f3)
if [ "$act" = "search" ]; then ok "the row's action is 'search'"; else bad "action was '$act'"; fi
if [ -n "$uid" ] && [ "$uid" != "-" ]; then ok "the row carries a user id"; else bad "the row has no user id"; fi
if [ ${#qh} -eq 64 ]; then ok "the row carries a 64-char sha256 query hash, not the query text"; else bad "query_hash was '${qh:0:20}' (len ${#qh})"; fi
raw=$(psql_ro "SELECT count(*) FROM audit_log WHERE query_hash LIKE '%turnaround%';")
if [ "${raw:-1}" = "0" ]; then ok "and the raw query text is nowhere in the table"; else bad "the raw query leaked into audit_log"; fi

# ------------------------------------------------------------------ 2.7
head "2.7  two-account leak test - B cannot tell forbidden from absent"
forbidden=$(ask "$jarB" "turnaround" "debug=true")
absent=$(ask "$jarB" "zzzq no such thing zzzq" "debug=true")
f=$(printf '%s' "$forbidden" | python "$T/strip.py")
a=$(printf '%s' "$absent" | python "$T/strip.py")
if [ "$f" = "$a" ]; then
  ok "B's response for an A-only query is byte-identical to a query matching nothing"
else
  bad "the responses differ - the refusal leaks that the document exists" "forbidden=$f
absent=$a"
fi
fh=$(printf '%s' "$forbidden" | jq_py "len(d.get('hits') or [])")
ah=$(printf '%s' "$absent" | jq_py "len(d.get('hits') or [])")
if [ "${fh:-1}" = "0" ] && [ "${ah:-1}" = "0" ]; then
  ok "and both return zero hits"
else
  bad "expected zero hits from both, got forbidden=$fh absent=$ah"
fi
name=$(ask "$jarB" "Q3_RFQ_Review.md")
nh=$(printf '%s' "$name" | jq_py "len(d.get('hits') or [])")
if [ "${nh:-1}" = "0" ]; then
  ok "B cannot reach an A-only document by exact filename either"
else
  bad "B resolved an A-only document by name ($nh hits)" "$name"
fi

echo
echo "==================================================================="
printf ' PHASE 2 VERIFICATION  passed=%d  failed=%d\n' "$passed" "$failed"
echo "==================================================================="
[ "$failed" -eq 0 ]
