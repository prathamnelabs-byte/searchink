"""Prove quota, async jobs and webhooks against the running engine."""
import json, threading, time, urllib.request, urllib.error, http.cookiejar
from http.server import BaseHTTPRequestHandler, HTTPServer

BASE = "http://127.0.0.1:8790"
received = []


class Hook(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        received.append(json.loads(self.rfile.read(n) or b"{}"))
        self.send_response(204); self.end_headers()

    def log_message(self, *a):
        pass


hook = HTTPServer(("127.0.0.1", 8905), Hook)
threading.Thread(target=hook.serve_forever, daemon=True).start()

cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
op.addheaders = [("User-Agent", "Mozilla/5.0")]
op.open(BASE + "/auth/login?next=%2F", timeout=30).read()


def call(path, method="GET", body=None, key=None, cookie=True):
    h, data = {}, None
    if body is not None:
        data = json.dumps(body).encode(); h["content-type"] = "application/json"
    if key:
        h["Authorization"] = "Bearer " + key
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    o = op if cookie else urllib.request.build_opener()
    try:
        with o.open(req, timeout=180) as r:
            return r.status, json.loads(r.read() or b"{}"), dict(r.headers)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}"), dict(e.headers)
        except Exception:
            return e.code, {}, dict(e.headers)


print("== monthly quota ==")
st, d, _ = call("/api/v1/api-keys", "POST", {"name": "quota 2", "monthly_quota": 2})
k = d["key"]
print("  created:", st, "| quota:", d.get("monthly_quota", "(not returned)"))
for i in range(3):
    st, b, h = call("/api/v1/search?q=warranty&limit=1", key=k, cookie=False)
    print(f"  call {i+1}: {st} | {b.get('error') or 'ok'} | quota-left {h.get('x-quota-remaining')}")

print("== async job + webhook ==")
st, d2, _ = call("/api/v1/api-keys", "POST", {"name": "async key"})
k2 = d2["key"]
st, job, _ = call("/api/v1/ask/async", "POST",
                  {"question": "What discount did we agree with Rameshbhai and why not 15 percent?",
                   "callback_url": "http://127.0.0.1:8905/hook"},
                  key=k2)
print("  submit:", st, "| job:", job.get("job_id"), "| poll:", job.get("poll"))

final = None
for i in range(30):
    time.sleep(4)
    st, j, _ = call("/api/v1/jobs/" + str(job.get("job_id")), key=k2)
    if j.get("status") in ("done", "failed"):
        final = j
        print(f"  after {(i+1)*4}s: {j.get('status')}")
        break
if final:
    print("  answer:", (final.get("answer") or final.get("error") or "")[:160])
    print("  evidence:", len(final.get("evidence") or []))

time.sleep(3)
print("  webhook delivered:", len(received), "| status:", (received[-1] or {}).get("status") if received else None)
print("  webhook keys:", list((received[-1] if received else {}).keys()))
