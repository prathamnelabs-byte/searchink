"""Time each section's API calls, twice, to separate cold cost from steady state."""
import json, time, urllib.request, urllib.error, http.cookiejar

B = 'http://127.0.0.1:8790'
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
op.open(B + '/auth/login?as=prathamnelabs@gmail.com', timeout=90).read()

PATHS = [
    ('home',        '/api/v1/workspace'),
    ('home',        '/api/v1/suggestions'),
    ('home',        '/api/v1/recent-searches'),
    ('home',        '/api/v1/pins'),
    ('home',        '/api/v1/departments'),
    ('search',      '/api/v1/search?q=invoice'),
    ('search',      '/api/v1/search?q=internship%20report'),
    ('assistant',   '/api/v1/conversations?limit=20'),
    ('context',     '/api/v1/context?subject=reliance'),
    ('changes',     '/api/v1/document-changes?limit=40'),
    ('settings',    '/api/v1/settings/connectors'),
    ('sources',     '/api/v1/sources'),
    ('insights',    '/api/v1/analytics'),
    ('roles',       '/api/v1/roles'),
]

def hit(path, timeout=10):
    t = time.time()
    try:
        with op.open(urllib.request.Request(B + path), timeout=timeout) as r:
            r.read()
            return time.time() - t, r.status
    except urllib.error.HTTPError as e:
        return time.time() - t, e.code
    except Exception:
        return time.time() - t, 0


print('%-12s %-42s %8s' % ('section', 'endpoint', 'time'))
slow = []
for section, p in PATHS:
    d, st = hit(p)
    worst = d
    flag = '  <-- SLOW' if worst > 0.9 else ''
    print('%-12s %-42s %7.2fs%s' % (section, p[:42], worst, flag), flush=True)
    if worst > 0.9:
        slow.append((section, p, worst))
print('\nslow endpoints:', len(slow))
