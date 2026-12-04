"""One HTTP exchange over urllib, and the shape every client in the runner
takes so the tests can inject a fake:

    http(method, url, body=None, headers=None, timeout=5.0)
        -> HttpResponse(status, headers{lower-case}, json-or-None, raw bytes)

A connection failure (refused, timeout, unreachable) raises LinkError; any
HTTP status, 4xx/5xx included, is returned, never raised.
"""
import json
import socket
import urllib.error
import urllib.request


class LinkError(OSError):
    """The peer could not be reached (no HTTP answer at all)."""


class HttpResponse(object):
    __slots__ = ('status', 'headers', 'json', 'raw')

    def __init__(self, status, headers=None, body=None, raw=b''):
        self.status = int(status)
        self.headers = dict((str(k).lower(), v) for k, v in (headers or {}).items())
        self.json = body
        self.raw = raw

    @property
    def ok(self):
        return 200 <= self.status < 300

    def __repr__(self):
        return 'HttpResponse(%d, %r)' % (self.status, self.json)


def urllib_http(method, url, body=None, headers=None, timeout=5.0):
    data = None
    hdrs = {'Accept': 'application/json'}
    if body is not None:
        data = json.dumps(body).encode('utf-8')
        hdrs['Content-Type'] = 'application/json'
    hdrs.update(headers or {})
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            status = resp.status
            rh = dict(resp.headers.items())
    except urllib.error.HTTPError as e:
        try:
            raw = e.read()
        except Exception:
            raw = b''
        status = e.code
        rh = dict(e.headers.items()) if e.headers else {}
    except (urllib.error.URLError, socket.timeout, ConnectionError, OSError) as e:
        raise LinkError('%s %s: %s' % (method, url, getattr(e, 'reason', e)))
    parsed = None
    if raw:
        try:
            parsed = json.loads(raw.decode('utf-8'))
        except Exception:
            parsed = None
    return HttpResponse(status, rh, parsed, raw)


def error_text(resp, fallback):
    """The short reason an error body carries (Opentrons errors[], FastAPI detail, message)."""
    b = resp.json if resp is not None else None
    if isinstance(b, dict):
        errs = b.get('errors')
        if isinstance(errs, list) and errs and isinstance(errs[0], dict) and errs[0].get('detail'):
            return str(errs[0]['detail'])
        d = b.get('detail')
        if isinstance(d, str):
            return d
        if isinstance(d, list):
            return '; '.join('%s: %s' % ('.'.join(str(x) for x in (i.get('loc') or [])), i.get('msg', '')) for i in d if isinstance(i, dict))
        if isinstance(d, dict):
            return json.dumps(d)[:300]
        if b.get('message'):
            return str(b['message'])
        if b.get('error'):
            return str(b['error'])
    return fallback
