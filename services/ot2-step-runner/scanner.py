"""The gantry barcode scanner, read through the bridge daemon (spec §7.7).

The ot2-bridge owns the scanner's serial port; the runner never opens it. It
asks the bridge's local job server, POST http://127.0.0.1:31960/bridge/scan,
with a bearer token it mints itself from the bridge's own .env:

  token  = B64U(header) "." B64U(claims) "." B64U(HMAC_SHA256(secret, B64U(header) "." B64U(claims)))
  header = {"alg":"HS256","typ":"JWT"}  (exactly these bytes)
  claims = {"aud":"ot2-bridge","robotId":..,"deviceId":..,"kinds":["scan"],"sub":..,"iat":..,"exp":..,"jti":..}
  compact JSON, base64url without padding — the comment block at the token
  section of scripts/ot2-bridge.py, byte for byte (shared test vector in the tests).
"""
import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from collections import OrderedDict

from http_util import LinkError, urllib_http

BRIDGE_URL = 'http://127.0.0.1:31960'
TOKEN_AUDIENCE = 'ot2-bridge'
TOKEN_TTL_S = 300
_JWT_HEADER_JSON = '{"alg":"HS256","typ":"JWT"}'


def read_env_file(path):
    """KEY=VALUE lines (export, quotes and spaces around = tolerated). {} when missing."""
    out = {}
    try:
        with open(path, 'r') as f:
            lines = f.read().splitlines()
    except (IOError, OSError):
        return out
    for line in lines:
        s = line.strip()
        if not s or s.startswith('#') or '=' not in s:
            continue
        if s.startswith('export '):
            s = s[7:].strip()
        k, v = s.split('=', 1)
        k, v = k.strip(), v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
            v = v[1:-1]
        out[k] = v
    return out


def _b64url(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def sign_token(claims, secret):
    header = _b64url(_JWT_HEADER_JSON.encode('ascii'))
    body = _b64url(json.dumps(claims, separators=(',', ':'), ensure_ascii=False).encode('utf-8'))
    signing_input = header + '.' + body
    sig = hmac.new(secret.encode('utf-8'), signing_input.encode('ascii'), hashlib.sha256).digest()
    return signing_input + '.' + _b64url(sig)


def mint_scan_token(secret, device_id, robot_id, now=None, jti=None, sub='ot2-step-runner'):
    now = int(time.time() if now is None else now)
    return sign_token(OrderedDict([
        ('aud', TOKEN_AUDIENCE), ('robotId', robot_id or ''), ('deviceId', device_id),
        ('kinds', ['scan']), ('sub', sub), ('iat', now), ('exp', now + TOKEN_TTL_S),
        ('jti', jti or secrets.token_hex(8)),
    ]), secret)


class BridgeScanner(object):
    def __init__(self, bridge_env_path, http=None, base_url=BRIDGE_URL, clock=None):
        self.env_path = bridge_env_path
        self._http = http or urllib_http
        self.base = base_url.rstrip('/')
        self._clock = clock or time.time

    def _creds(self):
        env = read_env_file(self.env_path)
        secret = env.get('BRIDGE_TOKEN_SECRET') or ''
        device = env.get('BRIDGE_DEVICE_ID') or ''
        if not secret or not device:
            raise RuntimeError('Scanner Bridge Not Configured')
        return secret, device, env.get('BRIDGE_ROBOT_ID') or ''

    def token(self):
        secret, device, robot = self._creds()
        return mint_scan_token(secret, device, robot, now=self._clock())

    def _headers(self):
        return {'Authorization': 'Bearer ' + self.token()}

    def available(self):
        """Preflight: the bridge answers GET /bridge/health with our token."""
        try:
            r = self._http('GET', self.base + '/bridge/health', None, self._headers(), 3.0)
        except (LinkError, RuntimeError):
            return False
        return r.ok

    def scan(self, timeout_ms, context_ref=None):
        """One scan. '' when nothing was read; raises nothing."""
        body = {'source': 'wax_filling'}
        if context_ref:
            body['contextRef'] = context_ref
        try:
            r = self._http('POST', self.base + '/bridge/scan', body, self._headers(), timeout_ms / 1000.0 + 15.0)
        except (LinkError, RuntimeError):
            return ''
        if not r.ok or not isinstance(r.json, dict):
            return ''
        return str(r.json.get('barcode') or '')
