"""Prove the device cap: five sign-ins, the sixth refused, revoke one, sign in again."""
import json, uuid, urllib.request, urllib.error

BASE = "http://127.0.0.1:8790"


def login(device_key, ua="Mozilla/5.0 (Windows NT 10.0) Chrome/141"):
    """Sign in as a distinct browser profile."""
    req = urllib.request.Request(BASE + "/auth/login?next=%2F", headers={
        "Cookie": f"ns_device={device_key}",
        "User-Agent": ua,
    })
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=30) as r:
            return r.status, r.headers.get("set-cookie", ""), False
    except urllib.error.HTTPError as e:
        body = e.read()
        try:
            data = json.loads(body)
        except Exception:
            data = {}
        return e.code, "", data.get("error")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


print("== sign in from five devices ==")
keys = []
for i in range(5):
    key = str(uuid.uuid4())
    keys.append(key)
    status, cookie, err = login(key)
    ok = "session" in cookie.lower()
    print(f"  device {i+1}: {status} {'signed in' if ok else err}")

print("== the sixth device ==")
sixth = str(uuid.uuid4())
status, cookie, err = login(sixth)
print(f"  device 6: {status} {err}")
print("  refused correctly:", status == 403 and err == "device_limit")

# a session from device 1, to list and revoke
jar_session = None
req = urllib.request.Request(BASE + "/auth/login?next=%2F", headers={
    "Cookie": f"ns_device={keys[0]}", "User-Agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/141"})
opener = urllib.request.build_opener(_NoRedirect)
try:
    opener.open(req, timeout=30)
except urllib.error.HTTPError as e:
    jar_session = e.headers.get("set-cookie", "")

cookie_header = "; ".join(p.split(";")[0] for p in jar_session.split(", "))
def api(path, method="GET"):
    r = urllib.request.Request(BASE + path, headers={"Cookie": cookie_header}, method=method)
    try:
        with urllib.request.urlopen(r, timeout=60) as x:
            return x.status, json.loads(x.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

st, d = api("/api/v1/devices")
print("== device list ==")
print(f"  {d.get('active')} of {d.get('limit')} used · remaining {d.get('remaining')}")
for dev in (d.get("devices") or [])[:6]:
    print(f"   - {dev['label']:22} {dev['ip'] or '-'}  {'THIS DEVICE' if dev['this_device'] else ''}")

victim = next((x for x in d.get("devices") or [] if not x["this_device"]), None)
if victim:
    st, r = api("/api/v1/devices/" + victim["id"], "DELETE")
    print(f"== revoke {victim['label']}: {st} {r}")

print("== the sixth device tries again ==")
status, cookie, err = login(sixth, ua="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605")
print(f"  device 6: {status} {'signed in' if 'session' in cookie.lower() else err}")
