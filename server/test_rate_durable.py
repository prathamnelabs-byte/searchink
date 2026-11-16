"""Rate limits must survive a process restart, or the limit is decorative."""
import json, os, subprocess, sys, time, urllib.request, urllib.error, http.cookiejar

SERVER = r"C:\Users\Pratham Ramnani\Downloads\nelabs-search\server"
BASE = "http://127.0.0.1:8797"
env = dict(os.environ, PORT="8797", API_RATE_LIMIT_PER_MIN="2")


def wait_up(tries=40):
    for _ in range(tries):
        try:
            with urllib.request.urlopen(BASE + "/health", timeout=2) as r:
                if json.loads(r.read()).get("status") == "ok":
                    return True
        except Exception:
            pass
        time.sleep(1)
    return False


def start():
    p = subprocess.Popen(["node", "dist/index.js"], cwd=SERVER, env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return p if wait_up() else None


def call(path, method="GET", body=None, key=None, opener=None):
    h, data = {}, None
    if body is not None:
        data = json.dumps(body).encode(); h["content-type"] = "application/json"
    if key:
        h["Authorization"] = "Bearer " + key
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    o = opener or urllib.request.build_opener()
    try:
        with o.open(req, timeout=120) as r:
            return r.status, json.loads(r.read() or b"{}"), dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}"), dict(e.headers)


proc = start()
print("instance up:", bool(proc))

cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
op.addheaders = [("User-Agent", "Mozilla/5.0")]
op.open(BASE + "/auth/login?next=%2F", timeout=30).read()
st, d, _ = call("/api/v1/api-keys", "POST", {"name": "durable limit"}, opener=op)
key = d["key"]
print("key made:", st)

for i in range(3):
    st, b, h = call("/api/v1/search?q=warranty&limit=1", key=key)
    print(f"  before restart, call {i+1}: {st} {b.get('error') or 'ok'} | remaining {h.get('x-ratelimit-remaining')}")

proc.terminate(); proc.wait(timeout=15)
print("stopped")
time.sleep(1)
proc2 = start()
print("restarted:", bool(proc2))

st, b, h = call("/api/v1/search?q=warranty&limit=1", key=key)
print(f"  after restart: {st} {b.get('error') or 'ok'} | remaining {h.get('x-ratelimit-remaining')}")
print("  VERDICT:", "limit survived restart" if st == 429 else "LIMIT RESET ON RESTART")
proc2.terminate()
