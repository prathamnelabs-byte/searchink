"""Exercise the completed API surface: scopes, expiry, usage, contract, audit."""
import json, urllib.request, urllib.error, http.cookiejar

BASE = "http://127.0.0.1:8790"

cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
op.addheaders = [("User-Agent", "Mozilla/5.0")]
op.open(BASE + "/auth/login?next=%2F", timeout=30).read()


def call(path, method="GET", body=None, key=None):
    h = {}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h["content-type"] = "application/json"
    if key:
        h["Authorization"] = "Bearer " + key
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    opener = op if key is None else urllib.request.build_opener()
    try:
        with opener.open(req, timeout=180) as r:
            return r.status, json.loads(r.read() or b"{}"), dict(r.headers)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}"), dict(e.headers)
        except Exception:
            return e.code, {}, dict(e.headers)


print("== 1. a search-only key cannot ask ==")
st, d, _ = call("/api/v1/api-keys", "POST", {"name": "search-only", "scopes": ["search"]})
k_search = d["key"]
print("   created:", st, "| scopes:", d.get("scopes"))
st, b, _ = call("/api/v1/ask", "POST", {"question": "what is warranty"}, key=k_search)
print("   ask     :", st, "|", b.get("error"), "| needs:", b.get("scope_required"))
st, b, _ = call("/api/v1/search?q=warranty&limit=2", key=k_search)
print("   search  :", st, "| hits:", len(b.get("hits") or []))

print("== 2. a full key still answers ==")
st, d2, _ = call("/api/v1/api-keys", "POST", {"name": "full", "expires_in_days": 30})
k_full = d2["key"]
print("   created:", st, "| scopes:", d2.get("scopes"), "| expires:", (d2.get("expires_at") or "")[:10])
st, b, h = call("/api/v1/ask", "POST", {"question": "What discount did we agree with Rameshbhai and why not 15 percent?"}, key=k_full)
print("   ask     :", st, "| evidence:", len(b.get("evidence") or []),
      "| rate-left:", h.get("x-ratelimit-remaining"))

print("== 3. usage is recorded per key ==")
st, b, _ = call(f"/api/v1/api-keys/{d2['id']}/usage")
print("   usage   :", st, "| total:", b.get("total"), "| errors:", b.get("errors"))
for row in (b.get("by_path") or [])[:3]:
    print("      ", row["path"], row["status"], row["calls"])

print("== 4. an expired key is refused ==")
st, d3, _ = call("/api/v1/api-keys", "POST", {"name": "short-lived", "expires_in_days": 1})
k_short = d3["key"]
print("   before expiry:", call("/api/v1/search?q=warranty&limit=1", key=k_short)[0])
import subprocess
subprocess.run([r"C:\Users\Pratham Ramnani\Downloads\nelabs-search\infra\local-db.sh".replace("\\", "\\\\") if False else "bash",
                r"C:\Users\Pratham Ramnani\Downloads\nelabs-search\infra\local-db.sh", "psql", "-c",
                f"UPDATE api_keys SET expires_at = now() - interval '1 hour' WHERE id = '{d3['id']}'"],
               cwd=r"C:\Users\Pratham Ramnani\Downloads\nelabs-search", capture_output=True)
st, b, _ = call("/api/v1/search?q=warranty&limit=1", key=k_short)
print("   after expiry :", st, "|", b.get("error"))

print("== 5. contract ==")
st, spec, _ = call("/api/v1/openapi.json")
print("   openapi :", st, "| version:", spec.get("openapi"), "| paths:", len(spec.get("paths") or {}))
st, agent, _ = call("/api/v1/agent")
print("   agent   :", st, "| scopes:", (agent.get("auth") or {}).get("scopes"))
