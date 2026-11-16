"""Verify the extended API surface: new scopes, write gating, client tracking, activity."""
import json, urllib.request, urllib.error, http.cookiejar

BASE = "http://127.0.0.1:8790"
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
op.addheaders = [("User-Agent", "Mozilla/5.0")]
op.open(BASE + "/auth/login?next=%2F", timeout=30).read()


def call(path, method="GET", body=None, key=None, headers=None):
    h = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode(); h["content-type"] = "application/json"
    if key:
        h["Authorization"] = "Bearer " + key
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    # A key call must not carry a session cookie, or the session identity wins and
    # the API guard is bypassed entirely.
    opener = op if key is None else urllib.request.build_opener()
    try:
        with opener.open(req, timeout=180) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}


st, d = call("/api/v1/api-keys", "POST", {"name": "Claude Desktop"})
default_key = d["key"]
print("1. default scopes  ->", d.get("scopes"))
print("   write included? ->", "write" in (d.get("scopes") or []), "(must be False)")

st, d2 = call("/api/v1/api-keys", "POST", {"name": "Write agent", "scopes": ["search", "write"]})
write_key = d2["key"]
print("2. explicit write  ->", d2.get("scopes"))

CLIENT = {"x-searchink-client": "Claude Desktop", "user-agent": "claude-desktop/1.2"}

print("3. read tier with default key")
for path in ["/api/v1/changes?limit=2", "/api/v1/graph/status", "/api/v1/sources", "/api/v1/conversations/connectors"]:
    code, body = call(path, key=default_key, headers=CLIENT)
    print(f"   {path[:38]:40} {code}")

print("4. write paths are closed to the default key")
code, body = call("/api/v1/generate", "POST", {"title": "x", "body": "y", "format": "md"}, key=default_key, headers=CLIENT)
print(f"   POST /generate        {code} {body.get('error')}")
code, body = call("/api/v1/changes", "POST", {"title": "x"}, key=default_key, headers=CLIENT)
print(f"   POST /changes         {code} {body.get('error')}")

print("5. admin surfaces stay closed to every key")
code, body = call("/api/v1/roles", key=default_key, headers=CLIENT)
print(f"   GET /roles            {code} {body.get('error')}")
code, body = call("/api/v1/system/status", key=default_key, headers=CLIENT)
print(f"   GET /system/status    {code} {body.get('error')}")

print("6. a second agent, same workspace")
other = {"x-searchink-client": "ChatGPT", "user-agent": "OpenAI-GPT/1"}
call("/api/v1/search?q=warranty&limit=2", key=default_key, headers=other)
call("/api/v1/context?subject=Rameshbhai", key=default_key, headers=CLIENT)

st, act = call("/api/v1/api-activity?days=7")
print("7. activity totals   ->", act.get("totals"))
for r in (act.get("rollups") or [])[:4]:
    print(f"   {r['client']:16} key={r['key_name'][:14]:16} calls={r['calls']:3} "
          f"err={r['errors']} tokens={r['tokens_in'] + r['tokens_out']}")
rec = (act.get("recent") or [])[:3]
print("8. recent feed")
for r in rec:
    print(f"   {r['client'][:14]:16} {r['method']:5} {r['path'][:34]:36} {r['status']} {r['duration_ms']}ms")
