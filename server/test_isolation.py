import urllib.request, urllib.error, http.cookiejar, json, subprocess, random

BASE = "http://127.0.0.1:8790"
REPO = "C:/Users/Pratham Ramnani/Downloads/nelabs-search"

def psql(sql):
    r = subprocess.run(["bash", "infra/local-db.sh", "psql", "-t", "-A", "-c", sql],
                       capture_output=True, text=True, cwd=REPO, timeout=60)
    return (r.stdout or r.stderr).strip()

def session():
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    op.addheaders = [("User-Agent", "Mozilla/5.0")]
    return op

def call(op, path, method="GET", body=None, timeout=90):
    data = json.dumps(body).encode() if body is not None else (b"{}" if method == "POST" else None)
    r = urllib.request.Request(BASE + path, data=data,
                               headers={"content-type": "application/json"}, method=method)
    try:
        with op.open(r, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {}

email = f"isolation.test.{random.randint(10000,99999)}@nelabs.example"
pw = "test-password-123"

print("=== 1. register a new person ===")
anon = session()
st, d = call(anon, "/auth/register", "POST", {"email": email, "password": pw, "display_name": "Isolation Test"})
print("   ", st, json.dumps(d)[:220])
ws = d.get("workspace") or {}
print("    workspace slug:", ws.get("slug"))

print("\n=== 2. sign in as them ===")
them = session()
st, d = call(them, "/auth/password", "POST", {"email": email, "password": pw})
print("   ", st, json.dumps(d)[:160])
st, me = call(them, "/api/v1/me")
print("    /me:", json.dumps(me)[:200])

print("\n=== 3. can they see the owner's documents? ===")
for q in ["warranty", "hintonn", "odoo"]:
    st, d = call(them, f"/api/v1/search?q={q}&limit=5")
    print(f"    {q:10} -> {len(d.get('hits') or [])} hits  refused={d.get('refused')}")

print("\n=== 4. owner still works ===")
owner = session()
owner.open(BASE + "/auth/login?next=%2F", timeout=20).read()
st, d = call(owner, "/api/v1/search?q=warranty&limit=5")
print("    owner warranty ->", len(d.get("hits") or []), "hits")

print("\n=== 5. tenant rows ===")
print("    their tenant:", psql(f"SELECT t.slug FROM tenants t JOIN users u ON u.tenant_id=t.id WHERE u.email='{email}'"))
print("    their docs  :", psql(f"SELECT count(*) FROM documents d JOIN users u ON u.tenant_id=d.tenant_id WHERE u.email='{email}'"))
print("    their role  :", psql(f"SELECT r.name FROM roles r JOIN user_roles ur ON ur.role_id=r.id JOIN users u ON u.id=ur.user_id WHERE u.email='{email}'"))

print("\n=== cleanup ===")
psql(f"DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email='{email}');")
psql(f"DELETE FROM email_tokens WHERE user_id IN (SELECT id FROM users WHERE email='{email}');")
psql(f"DELETE FROM login_events WHERE user_id IN (SELECT id FROM users WHERE email='{email}');")
psql(f"DELETE FROM users WHERE email='{email}';")
psql(f"DELETE FROM tenants WHERE slug='{ws.get('slug')}';")
print("    removed:", psql(f"SELECT count(*) FROM users WHERE email='{email}'"), "user(s) left")
