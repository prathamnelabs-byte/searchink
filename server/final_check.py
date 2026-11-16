"""Full-system check across every area changed in this session."""
import json, urllib.request, urllib.error, http.cookiejar

B = 'http://127.0.0.1:8790'
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
op.open(B + '/auth/login?as=prathamnelabs@gmail.com', timeout=90).read()


def call(path, method='GET', body=None, timeout=240):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(B + path, data=data,
                                headers={'content-type': 'application/json'}, method=method)
    try:
        with op.open(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b'{}')
    except urllib.error.HTTPError as e:
        return e.code, {}
    except Exception as e:
        return 0, {'err': type(e).__name__}


checks = []
s, d = call('/health')
checks.append(('health', s, 'ok' if d.get('status') == 'ok' else 'bad'))

s, d = call('/api/v1/search?q=internship')
checks.append(('search', s, '%d hits' % len(d.get('hits') or [])))

s, d = call('/api/v1/conversations')
checks.append(('conversations', s, '%d threads' % len(d.get('threads') or [])))

s, d = call('/api/v1/context?subject=reliance')
keys = [k for k in ('documents', 'messages', 'conversations') if k in d]
checks.append(('context window', s, '+'.join(keys) or 'no keys'))

s, d = call('/api/v1/settings/connectors')
checks.append(('settings connectors', s, '%d connectors' % len(d.get('connectors') or [])))

s, d = call('/api/v1/document-changes?limit=20')
checks.append(('change tracker', s, '%d entries' % len(d.get('changes') or [])))

s, d = call('/api/v1/access/features')
checks.append(('feature access', s, '%d features / %d roles' % (len(d.get('features') or []), len(d.get('roles') or []))))

s, d = call('/api/v1/admin/logins?limit=20')
checks.append(('login monitor', s, '%d events' % len(d.get('logins') or [])))

s, d = call('/api/v1/analytics')
checks.append(('analytics', s, 'objects' if d else 'empty'))

s, d = call('/api/v1/departments')
depts = d.get('departments') or d.get('items') or []
checks.append(('departments', s, '%d' % len(depts)))

s, d = call('/api/v1/volumes')
checks.append(('volumes (C: excluded)', s, '%d listed' % len(d.get('volumes') or [])))

s, d = call('/api/v1/documents/needs-name')
items = d.get('documents') or d.get('items') or []
checks.append(('rename queue', s, '%d queued' % len(items)))

s, d = call('/api/v1/sources')
drv = d.get('drive') or {}
checks.append(('sources / drive', s, 'drive connected=%s' % drv.get('connected')))

s, d = call('/api/v1/roles')
checks.append(('roles', s, '%d' % len(d.get('roles') or [])))

s, d = call('/api/v1/ask', 'POST', {'question': 'how many documents are indexed?'}, 300)
checks.append(('assistant answer', s, 'answered' if (d.get('answer') or d.get('text')) else 'no answer'))

bad = 0
for name, code, note in checks:
    flag = 'OK ' if code == 200 else 'FAIL'
    if code != 200:
        bad += 1
    print('%-3s %-24s %s  %s' % (flag, name, code, note))
print('\n%d/%d checks passed' % (len(checks) - bad, len(checks)))
