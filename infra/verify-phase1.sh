#!/usr/bin/env bash
# Phase 1 verification - runs the plan's own "Done when" criteria.
#
# Tasks 1.5, 1.6 and 1.8 are covered by the unit tests and the calibration
# script; this exercises the parts that are only observable through the API:
#   1.7  intent routing      ("summarise the Q3 review" -> answer,
#                             "Q3 review file" -> list)
#   1.9  refused: true semantics - a typed response, not an empty array
# and the end-to-end behaviour the phase's Goal describes: ranked, grounded,
# and able to refuse.
#
# Usage: ./infra/verify-phase1.sh     (database and API must be running)

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API="${NS_API:-http://127.0.0.1:8790}"
TMP="$(cygpath -m "$REPO_ROOT/.data/tmp" 2>/dev/null || printf '%s' "$REPO_ROOT/.data/tmp")"
mkdir -p "$TMP"
JAR="$TMP/ns_p1_cookies.txt"

pass=0; fail=0
ok()   { printf "  \033[32mPASS\033[0m  %s\n" "$1"; pass=$((pass+1)); }
bad()  { printf "  \033[31mFAIL\033[0m  %s\n" "$1"; [ -n "${2:-}" ] && printf "        %s\n" "${2:0:300}"; fail=$((fail+1)); }
head() { printf "\n\033[1m%s\033[0m\n" "$1"; }

jq_py() { python -c "import sys,json;d=json.load(sys.stdin);print($1)" 2>/dev/null; }

curl -s -m 10 -c "$JAR" -o "$TMP/ns_p1_login.html" -L "$API/auth/login"

ask() { curl -s -m 20 -b "$JAR" --get --data-urlencode "q=$1" ${2:+--data-urlencode "debug=true"} "$API/api/v1/search"; }

# ------------------------------------------------------------------ 1.7
head "1.7  Intent routing"
r1=$(ask "summarise the Q3 review")
m1=$(printf '%s' "$r1" | jq_py "d['intent']")
[ "$m1" = "answer" ] && ok "'summarise the Q3 review' -> answer" \
                     || bad "expected answer, got '$m1'" "$r1"

r2=$(ask "Q3 review file")
m2=$(printf '%s' "$r2" | jq_py "d['intent']")
[ "$m2" = "files" ] && ok "'Q3 review file' -> files" \
                    || bad "expected files, got '$m2'" "$r2"

# ------------------------------------------------------------------ 1.9
# ------------------------------------------------------------------ 1.3
head "1.3  Hybrid query - both arms"
idq=$(ask "RFQ-2291" "debug")
lex=$(printf '%s' "$idq" | jq_py "len((d.get('diagnostics') or {}).get('arm_hits',{}).get('lexical',[]))")
if [ "${lex:-0}" -gt 0 ]; then
  ok "the lexical arm finds the RFQ-2291 identifier ($lex hit(s))"
else
  bad "the lexical arm did not find RFQ-2291" "$idq"
fi

par=$(ask "how fast do we close deals" "debug")
vec=$(printf '%s' "$par" | jq_py "len((d.get('diagnostics') or {}).get('arm_hits',{}).get('vector',[]))")
if [ "${vec:-0}" -gt 0 ]; then
  ok "the vector arm returns candidates for a paraphrase ($vec hit(s))"
else
  bad "the vector arm returned nothing for a paraphrase" "$par"
fi

both=$(printf '%s' "$idq" | jq_py "len((d.get('diagnostics') or {}).get('arms',[]))")
if [ "${both:-0}" -ge 2 ]; then
  ok "both arms ran on the same query (fused, not either/or)"
else
  bad "only $both arm(s) ran" "$idq"
fi

head "1.9  refused: true semantics"
off=$(ask "price of tea in china")
ref=$(printf '%s' "$off" | jq_py "d['refused']")
rsn=$(printf '%s' "$off" | jq_py "d['reason'] or ''")
if [ "$ref" = "True" ]; then
  ok "an off-topic question returns refused: true"
  [ -n "$rsn" ] && ok "and carries a reason: ${rsn:0:80}" || bad "refusal had no reason" "$off"
else
  bad "off-topic query was NOT refused" "$off"
fi

hits_off=$(printf '%s' "$off" | jq_py "len(d['hits'])")
[ "$hits_off" = "0" ] && ok "a refusal returns no hits (not a weak match)" \
                      || bad "refusal returned $hits_off hits"

# a refusal must be a 200, never a 404 - it is a real answer, not an error
code=$(curl -s -m 20 -o "$TMP/ns_p1_off.json" -w "%{http_code}" -b "$JAR" --get \
  --data-urlencode "q=price of tea in china" "$API/api/v1/search")
[ "$code" = "200" ] && ok "refusal is HTTP 200, not 404" || bad "refusal returned HTTP $code"

# ------------------------------------------------------------------ grounded
head "Grounded answers"
on=$(ask "turnaround" "debug")
n=$(printf '%s' "$on" | jq_py "len(d['hits'])")
[ "${n:-0}" -gt 0 ] && ok "an on-topic query returns $n document(s)" || bad "no hits for 'turnaround'" "$on"

segs=$(printf '%s' "$on" | jq_py "len(d['answer'])")
cits=$(printf '%s' "$on" | jq_py "len(d['citations'])")
if [ "${segs:-0}" -gt 0 ]; then
  ok "answer assembled from $segs verbatim segment(s) with $cits citation(s)"
  unresolved=$(printf '%s' "$on" | jq_py "sum(1 for c in d['citations'] if not c.get('document_id'))")
  [ "$unresolved" = "0" ] && ok "every citation resolves to a document id" \
                          || bad "$unresolved citations had no document id"
else
  bad "no answer segments assembled for an answer-seeking query" "$on"
fi

# the answer must be a list for a file-seeking query
files=$(ask "find the incident report")
fsegs=$(printf '%s' "$files" | jq_py "len(d['answer'])")
[ "$fsegs" = "0" ] && ok "a file-seeking query returns rows and no prose" \
                   || bad "file-seeking query produced $fsegs answer segments"

# ------------------------------------------------------------------ pipeline
head "Pipeline diagnostics"
d=$(printf '%s' "$on" | jq_py "d.get('diagnostics',{})")
echo "        $d"
den=$(printf '%s' "$on" | jq_py "d['diagnostics']['density']")
flr=$(printf '%s' "$on" | jq_py "d['diagnostics']['floor']")
if [ -n "$den" ] && [ -n "$flr" ]; then
  ok "density $den reported against floor $flr"
else
  bad "diagnostics missing density/floor" "$on"
fi

echo
printf "\033[1m%s\033[0m  passed=%d  failed=%d\n" "PHASE 1 VERIFICATION" "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
