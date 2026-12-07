"""BIMS wire (spec §8): everything under /api/agent/step-runner/, header
x-agent-api-key. BIMS never paces motion: every call here has a timeout and
the callers treat a failure as "BIMS offline", never as a robot failure."""
import urllib.parse

from http_util import LinkError, error_text, urllib_http

PREFIX = '/api/agent/step-runner'


class BimsError(RuntimeError):
    def __init__(self, message, status=None):
        RuntimeError.__init__(self, message)
        self.status = status


class BimsClient(object):
    def __init__(self, base_url, api_key, device_id, http=None):
        self.base = (base_url or '').rstrip('/')
        self.key = api_key or ''
        self.device_id = device_id
        self._http = http or urllib_http

    def _req(self, method, path, body=None, timeout=10.0, query=None):
        if not self.base:
            raise LinkError('BIMS_BASE_URL is not set')
        url = self.base + PREFIX + path
        if query:
            url += '?' + urllib.parse.urlencode(query)
        return self._http(method, url, body, {'x-agent-api-key': self.key}, timeout)

    def assignment(self, wait_ms=20000):
        """A RunnerAssignment dict, or None (204)."""
        r = self._req('GET', '/assignment', query={'deviceId': self.device_id, 'waitMs': int(wait_ms)},
                      timeout=wait_ms / 1000.0 + 10.0)
        if r.status == 204:
            return None
        if not r.ok or not isinstance(r.json, dict):
            raise BimsError(error_text(r, 'assignment answered %d' % r.status), r.status)
        return r.json

    def events(self, run_id, events):
        """POST a batch (<= 200). Returns {accepted, control}."""
        r = self._req('POST', '/events', {'deviceId': self.device_id, 'runId': run_id, 'events': events}, timeout=15.0)
        if not r.ok:
            raise BimsError(error_text(r, 'events answered %d' % r.status), r.status)
        return r.json if isinstance(r.json, dict) else {}

    def control(self, run_id, after, wait_ms=20000):
        """{seq, action} or None (204)."""
        r = self._req('GET', '/control', query={'deviceId': self.device_id, 'runId': run_id, 'after': int(after),
                                                 'waitMs': int(wait_ms)}, timeout=wait_ms / 1000.0 + 10.0)
        if r.status == 204:
            return None
        if not r.ok or not isinstance(r.json, dict):
            raise BimsError(error_text(r, 'control answered %d' % r.status), r.status)
        return r.json

    def heartbeat(self, body):
        r = self._req('POST', '/heartbeat', body, timeout=10.0)
        if not r.ok:
            raise BimsError(error_text(r, 'heartbeat answered %d' % r.status))
        return r.json if isinstance(r.json, dict) else {}

    def check_cart(self, run_id, cart, barcode, timeout_s):
        """{decision, reason}. Raises LinkError / BimsError when BIMS cannot answer."""
        r = self._req('POST', '/check-cart', {'deviceId': self.device_id, 'runId': run_id, 'cart': int(cart),
                                               'barcode': barcode}, timeout=timeout_s)
        if not r.ok or not isinstance(r.json, dict):
            raise BimsError(error_text(r, 'check-cart answered %d' % r.status), r.status)
        if r.json.get('decision') not in ('fill', 'skip'):
            raise BimsError('check-cart gave no decision')
        return r.json
