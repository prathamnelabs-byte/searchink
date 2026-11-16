"""Prove an external agent can call SearchInk with an API key and no session."""
import urllib.request, urllib.error, http.cookiejar, json

BASE = "http://127.0.0.1:8790"

def opener(cookies=True):
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj)) if cookies \
         else urllib.request.build_opener()
    op.addheaders = [("User-Agent", "Mozilla/5.0")]
    return op

def call(op, path, method="GET", body=None, headers=None, timeout=120):
    data = json.dumps(body).encode() if body is not None else (b"{}" if method == "POST" else None)
    h = {}
    if data is not None: h["content-type"] = "application/json"
    if headers: h.update(headers)
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    try:
        with op.open(req, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {}

# 1. signed-in owner creates a key
owner = opener()
owner.open(BASE + "/auth/login?next=%2F", timeout=30).read()
st, d = call(owner, "/api/v1/api-keys", "POST", {"name": "Demo quotation tool"})
key = d.get("key")
print("1. create key        ->", st, "| prefix:", d.get("prefix"), "| key starts:", (key or "")[:12])

st, d = call(owner, "/api/v1/api-keys")
print("2. list keys         ->", st, "| count:", len(d.get("keys") or []))

# 3. NO cookie, NO session — only the key. This is the external agent.
agent = opener(cookies=False)
st, d = call(agent, "/api/v1/ask", "POST",
             {"question": "what is in my documents?"},
             {"Authorization": f"Bearer {key}"})
print("3. ask with key only ->", st,
      "| answer chars:", len((d.get("answer") or "")),
      "| sources:", len(d.get("sources") or []))

# 4. same call with no key must be refused
st, d = call(opener(cookies=False), "/api/v1/ask", "POST", {"question": "what is in my documents?"})
print("4. ask with no auth  ->", st, "|", d.get("error"))

# 5. a bad key must also be refused
st, d = call(agent, "/api/v1/search?q=warranty", headers={"Authorization": "Bearer sk_live_deadbeef"})
print("5. search, bad key   ->", st, "|", d.get("error"))

# 6. search with the real key
st, d = call(agent, "/api/v1/search?q=warranty&limit=3", headers={"Authorization": f"Bearer {key}"})
print("6. search with key   ->", st, "| hits:", len(d.get("hits") or []))

# 7. revoke, then confirm the same key stops working
st, d = call(owner, "/api/v1/api-keys", "GET")
kid = (d.get("keys") or [{}])[0].get("id")
st, d = call(owner, f"/api/v1/api-keys/{kid}", "DELETE")
print("7. revoke key        ->", st, "|", d.get("ok"))
st, d = call(agent, "/api/v1/search?q=warranty", headers={"Authorization": f"Bearer {key}"})
print("8. revoked key use   ->", st, "|", d.get("error"))
