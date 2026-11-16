"""A receiver must be able to prove a callback came from SearchInk."""
import hashlib, hmac, json, threading, time, urllib.request, urllib.error, http.cookiejar
from http.server import BaseHTTPRequestHandler, HTTPServer

BASE = "http://127.0.0.1:8790"
SECRET: dict[str, str] = {}
RESULT: dict[str, object] = {}


class Hook(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n)
        sig = self.headers.get("x-searchink-signature") or ""
        secret = SECRET.get("v", "")
        ok = False
        detail = "no signature header"
        if sig.startswith("t=") and ",v1=" in sig:
            t, v1 = sig[2:].split(",v1=", 1)
            expected = hmac.new(secret.encode(), f"{t}.".encode() + body, hashlib.sha256).hexdigest()
            ok = hmac.compare_digest(expected, v1)
            detail = "verified" if ok else "signature mismatch"
        RESULT.update(ok=ok, detail=detail, has_sig=bool(sig))
        self.send_response(204); self.end_headers()

    def log_message(self, *a):
        pass


hook = HTTPServer(("127.0.0.1", 8906), Hook)
threading.Thread(target=hook.serve_forever, daemon=True).start()

cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
op.addheaders = [("User-Agent", "Mozilla/5.0")]
op.open(BASE + "/auth/login?next=%2F", timeout=30).read()

req = urllib.request.Request(BASE + "/api/v1/api-keys", data=json.dumps({"name": "signed hook"}).encode(),
                             headers={"content-type": "application/json"}, method="POST")
issued = json.loads(op.open(req, timeout=60).read())
key, secret = issued["key"], issued.get("webhook_secret")
SECRET["v"] = secret or ""
print("webhook secret issued:", bool(secret), (secret or "")[:12] + "…")

req = urllib.request.Request(BASE + "/api/v1/ask/async",
                             data=json.dumps({"question": "What discount did we agree with Rameshbhai?",
                                              "callback_url": "http://127.0.0.1:8906/hook"}).encode(),
                             headers={"content-type": "application/json", "authorization": "Bearer " + key},
                             method="POST")
job = json.loads(urllib.request.urlopen(req, timeout=60).read())
print("job:", job["job_id"])

for _ in range(30):
    time.sleep(3)
    r = urllib.request.Request(BASE + "/api/v1/jobs/" + job["job_id"],
                               headers={"authorization": "Bearer " + key})
    j = json.loads(urllib.request.urlopen(r, timeout=60).read())
    if j["status"] in ("done", "failed"):
        print("status:", j["status"], "| answer:", (j.get("answer") or j.get("error") or "")[:80])
        break

time.sleep(4)
print("signature:", RESULT)
