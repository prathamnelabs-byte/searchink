#!/usr/bin/env bash
# Phase 3 verification - runs the plan's own "Done when" criteria.
#
#   3.1 original bytes in the store, object_key points at them
#   3.2 one real file of each type produces readable body text
#   3.3 both detail responses carry the fields their screens render
#   3.4 signed URL works, then 403s; bytes never pass through the API
#   3.5 related documents are never ones you can't open
#   3.6 guessing an id you can't access returns 403
set -uo pipefail

BASE="${BASE:-http://127.0.0.1:8790}"
T=".data/tmp"
mkdir -p "$T"

USER_A="prathamnelabs@gmail.com"   # Operations only
USER_B="priya@nelabs.example"      # Engineering only

passed=0
failed=0

head() { printf '\n%s\n' "$1"; }
ok()   { passed=$((passed + 1)); printf '  PASS  %s\n' "$1"; }
bad()  { failed=$((failed + 1)); printf '  FAIL  %s\n' "$1"; [ -n "${2:-}" ] && printf '        %s\n' "$(printf '%s' "$2" | head -c 400)"; }
psql_ro() { ./infra/local-db.sh psql -tAc "$1"; }
jq_py() { JQPY="$1" python -c 'import json,os,sys; d=json.load(sys.stdin); print(eval(os.environ["JQPY"]))'; }

login() {
  local email="$1" jar="$T/j3_${1%%@*}.txt"
  curl -s -m 10 -c "$jar" -o /dev/null -L "$BASE/auth/login?as=$email"
  printf '%s' "$jar"
}

echo "==================================================================="
echo " PHASE 3 VERIFICATION - file detail and glance"
echo "==================================================================="

jarA=$(login "$USER_A")
jarB=$(login "$USER_B")

# pick ids we know the ACL of
ID_OPS=$(psql_ro "SELECT id FROM documents WHERE path LIKE '%Q3_RFQ_Review.md' LIMIT 1;")
ID_ENG=$(psql_ro "SELECT id FROM documents WHERE path LIKE '%Latency_Incident_Aug.md' LIMIT 1;")
ID_RESTRICTED=$(psql_ro "SELECT id FROM documents WHERE path = 'Confidential_Notes.md' LIMIT 1;")

# ------------------------------------------------------------------ 3.1
head "3.1  object storage - bytes in the store, object_key points at them"
keys=$(psql_ro "SELECT count(*) FROM documents WHERE object_key IS NOT NULL;")
total=$(psql_ro "SELECT count(*) FROM documents;")
if [ "${keys:-0}" = "$total" ] && [ "${total:-0}" -gt 0 ]; then
  ok "all $total documents have an object_key"
else
  bad "only $keys of $total documents have an object_key"
fi
nobj=$(find server/.data/objects -type f 2>/dev/null | wc -l | tr -d ' ')
if [ "${nobj:-0}" -ge "${total:-0}" ]; then
  ok "$nobj object files exist on disk"
else
  bad "only $nobj objects on disk for $total documents"
fi
match=$(python - <<'PY'
import hashlib, pathlib
objs = {p.name: p for p in pathlib.Path('server/.data/objects').rglob('*') if p.is_file()}
src = pathlib.Path('server/.data/watch/Operations/FY27/Policy_Supplement.pdf')
cand = objs.get('Policy_Supplement.pdf')
if not cand:
    print('missing'); raise SystemExit
a = hashlib.sha256(src.read_bytes()).hexdigest()
b = hashlib.sha256(cand.read_bytes()).hexdigest()
print('same' if a == b else 'diff')
PY
)
if [ "$match" = "same" ]; then
  ok "stored bytes are byte-identical to the source (sha256 match)"
else
  bad "stored bytes differ from the source"
fi

# ------------------------------------------------------------------ 3.2
head "3.2  text extraction - one real file of each type"
if (cd server && npm test 2>&1 | grep -q "^ℹ fail 0"); then
  n32=$(cd server && npm test 2>&1 | grep -c "✔ 3.2")
  ok "$n32 extraction tests pass against real .docx/.xlsx/.pdf fixtures"
else
  bad "extraction tests failed"
fi

# ------------------------------------------------------------------ 3.3
head "3.3  GET /documents/:id - both payloads carry the fields their screens render"
full=$(curl -s -m 20 -b "$jarA" "$BASE/api/v1/documents/$ID_OPS")
f_g=$(printf '%s' "$full" | jq_py "d.get('glance')")
f_title=$(printf '%s' "$full" | jq_py "d.get('title')")
f_body=$(printf '%s' "$full" | jq_py "len(d.get('body') or '')")
f_secs=$(printf '%s' "$full" | jq_py "len(d.get('sections') or [])")
if [ "$f_g" = "False" ] && [ "$f_title" = "Q3_RFQ_Review" ] && [ "${f_body:-0}" -gt 100 ] && [ "${f_secs:-0}" -gt 0 ]; then
  ok "full payload: glance=False, title, ${f_body}-char body, $f_secs sections"
else
  bad "full payload wrong" "$full"
fi

gl=$(curl -s -m 20 -b "$jarA" "$BASE/api/v1/documents/$ID_OPS?fields=glance")
g_g=$(printf '%s' "$gl" | jq_py "d.get('glance')")
g_prev=$(printf '%s' "$gl" | jq_py "len(d.get('preview') or '')")
g_body=$(printf '%s' "$gl" | jq_py "'body' in d")
if [ "$g_g" = "True" ] && [ "${g_prev:-0}" -gt 0 ] && [ "$g_body" = "False" ]; then
  ok "glance payload: glance=True, ${g_prev}-char preview, no body field"
else
  bad "glance payload wrong" "$gl"
fi
if [ "${g_prev:-9999}" -lt "${f_body:-0}" ]; then
  ok "glance is genuinely smaller than full (${g_prev} < ${f_body} chars)"
else
  bad "glance is not reduced: ${g_prev} vs full ${f_body}"
fi

# ------------------------------------------------------------------ 3.4
head "3.4  signed content URL - works now, 403s after expiry, bytes bypass the API"
c=$(curl -s -m 20 -b "$jarA" "$BASE/api/v1/documents/$ID_OPS/content")
url=$(printf '%s' "$c" | jq_py "d.get('url')")
pap=$(printf '%s' "$c" | jq_py "d.get('passes_through_api')")
if [ -n "$url" ] && [ "$url" != "None" ]; then ok "a signed URL was issued"; else bad "no URL: $c"; fi
if [ "$pap" = "False" ]; then ok "the response declares bytes do not pass through the API"; else bad "passes_through_api=$pap"; fi
if printf '%s' "$url" | grep -q "/objects/"; then ok "the URL targets the object route, not /api/v1"; else bad "URL is $url"; fi

code=$(curl -s -m 20 -o "$T/obj.bin" -w "%{http_code}" "$url")
size=$(wc -c < "$T/obj.bin" | tr -d ' ')
if [ "$code" = "200" ] && [ "${size:-0}" -gt 100 ]; then
  ok "fetching it returns 200 with $size bytes"
else
  bad "live fetch returned $code / $size bytes"
fi

# tampering with the signature must fail immediately
bad_url=$(printf '%s' "$url" | sed 's/sig=[^&]*/sig=AAAA/')
bcode=$(curl -s -m 20 -o /dev/null -w "%{http_code}" "$bad_url")
if [ "$bcode" = "403" ]; then ok "a forged signature gets 403"; else bad "forged sig got $bcode"; fi

# expiry: issue a 1-second URL and wait it out (the configured 5-minute TTL is
# asserted separately below, since waiting 5 minutes proves nothing new).
# The key must be fetched BEFORE `cd server`, or psql_ro's relative path breaks.
KEY_OPS=$(psql_ro "SELECT object_key FROM documents WHERE path LIKE '%Q3_RFQ_Review.md' LIMIT 1;")
short=$(cd server && node ../infra/signed-url.mjs "$KEY_OPS" 1 2>&1)
c1=$(curl -s -m 20 -o /dev/null -w "%{http_code}" "$short")
sleep 3
c2=$(curl -s -m 20 -o /dev/null -w "%{http_code}" "$short")
if [ "$c1" = "200" ] && [ "$c2" = "403" ]; then
  ok "a short-lived URL works, then 403s once expired (200 -> 403)"
else
  bad "expiry behaved as $c1 -> $c2, expected 200 -> 403"
fi
ttl=$(cd server && node -e "import('./dist/config.js').then(m => console.log(m.config.SIGNED_URL_TTL_SECONDS))" 2>&1)
if [ "${ttl:-0}" = "300" ]; then ok "the configured TTL is 300s (5 minutes), as the plan specifies"; else bad "TTL is $ttl, expected 300"; fi

# ------------------------------------------------------------------ 3.5
head "3.5  related documents - never ones you can't open"
rel=$(curl -s -m 30 -b "$jarA" "$BASE/api/v1/documents/$ID_OPS/related")
nrel=$(printf '%s' "$rel" | jq_py "len(d.get('related') or [])")
if [ "${nrel:-0}" -gt 0 ]; then ok "$nrel related document(s) returned for an Operations doc"; else bad "no related docs: $rel"; fi
# every returned id must be openable by A
allok=True
for rid in $(printf '%s' "$rel" | JQPY="[(x['id']) for x in (d.get('related') or [])]" python -c 'import json,os,sys; d=json.load(sys.stdin); print(" ".join(eval(os.environ["JQPY"])))' 2>/dev/null); do
  rc=$(curl -s -m 20 -o /dev/null -w "%{http_code}" -b "$jarA" "$BASE/api/v1/documents/$rid")
  [ "$rc" = "200" ] || allok="rc=$rc:$rid"
done
if [ "$allok" = "True" ]; then ok "every related id opens with 200 for this caller"; else bad "a related doc was not openable: $allok"; fi

# and B must not be handed A-only docs via related
relb=$(curl -s -m 30 -b "$jarB" "$BASE/api/v1/documents/$ID_ENG/related")
leak=False
for rid in $(printf '%s' "$relb" | JQPY="[(x['id']) for x in (d.get('related') or [])]" python -c 'import json,os,sys; d=json.load(sys.stdin); print(" ".join(eval(os.environ["JQPY"])))' 2>/dev/null); do
  rc=$(curl -s -m 20 -o /dev/null -w "%{http_code}" -b "$jarB" "$BASE/api/v1/documents/$rid")
  [ "$rc" = "200" ] || leak=True
done
if [ "$leak" = "False" ]; then ok "B's related panel leaks nothing they cannot open"; else bad "B was handed a related doc they cannot open"; fi

# ------------------------------------------------------------------ 3.6
head "3.6  403 handling - guessing an id you can't access"
code_forbidden=$(curl -s -m 20 -o /dev/null -w "%{http_code}" -b "$jarB" "$BASE/api/v1/documents/$ID_OPS")
if [ "$code_forbidden" = "403" ]; then ok "B opening an A-only document gets 403"; else bad "expected 403, got $code_forbidden"; fi
code_missing=$(curl -s -m 20 -o /dev/null -w "%{http_code}" -b "$jarA" "$BASE/api/v1/documents/00000000-0000-0000-0000-000000000000")
if [ "$code_missing" = "404" ]; then ok "a genuinely absent id gets 404 (distinguishable from 403)"; else bad "absent id got $code_missing"; fi
code_noauth=$(curl -s -m 20 -o /dev/null -w "%{http_code}" "$BASE/api/v1/documents/$ID_OPS")
if [ "$code_noauth" = "401" ]; then ok "no session gets 401, not 500"; else bad "no session got $code_noauth"; fi
if [ -n "$ID_RESTRICTED" ]; then
  code_r=$(curl -s -m 20 -o /dev/null -w "%{http_code}" -b "$jarA" "$BASE/api/v1/documents/$ID_RESTRICTED")
  if [ "$code_r" = "403" ]; then ok "the restricted document is 403 even for a signed-in user"; else bad "restricted doc got $code_r"; fi
fi

echo
echo "==================================================================="
printf ' PHASE 3 VERIFICATION  passed=%d  failed=%d\n' "$passed" "$failed"
echo "==================================================================="
[ "$failed" -eq 0 ]
