"""BIMS request signatures (ARM-SIGN-1, 2026-12-10).

BIMS signs every call it makes to this Pi with its own Ed25519 private key.
This Pi holds only BIMS's PUBLIC key, so a stolen Pi cannot sign as BIMS and
BIMS stores no per-Pi secret. BIMS side: src/lib/server/arm-signing.ts.

Signed text, one field per line (UTF-8)::

    bims-arm-v1
    <METHOD>
    <raw path + "?" + query, as received; no "?" when there is no query>
    <x-bims-ts: unix seconds>
    <x-bims-nonce>
    <x-bims-key-id: first 16 hex of sha256(raw public key)>
    <sha256 hex of the body>

How it plugs in: ``BimsSignatureMiddleware`` is a pure ASGI middleware, added
by scripts/install_bims_auth.py. It changes nothing in ``require_api_key``:

* a request with a VALID signature gets ``x-api-key`` set to this Pi's own
  ROBOT_ARM_API_KEY, so ``require_api_key`` (and every router that depends on
  it) lets it through;
* mode "either" (the install default): a request without a signature, or with
  a bad one, passes through untouched, so the shared x-api-key still works
  exactly as before;
* mode "signed": any ``x-api-key`` on an unsigned or badly signed request is
  removed (except from BIMS_AUTH_KEY_NETS), so only BIMS's signature opens
  the Pi. /health stays open;
* mode "off": the middleware does nothing.

Config (environment, ~/robot-arm/.env):
    BIMS_SIGNING_PUBLIC_KEYS   base64 raw 32-byte Ed25519 key(s), comma separated
    BIMS_AUTH_MODE             either (default) | signed | off
    BIMS_AUTH_MAX_SKEW_S       default 60
    BIMS_AUTH_KEY_NETS         mode "signed" only: networks (CIDR, comma separated)
                               whose callers may still use the shared x-api-key.
                               Default none. For the OT-2 step runner over the
                               USB cable: 169.254.0.0/16. NEVER 127.0.0.0/8: the
                               cloudflared tunnel reaches the app from loopback.

"signed" with no public key configured falls back to "either" (one startup
line) rather than locking BIMS out.

Cost: an unsigned request pays one header scan. A signed one is read whole
(FastAPI reads the body anyway), hashed, and verified once: with the
``cryptography`` or PyNaCl package ~0.1 ms; with neither, a stdlib-only
Ed25519 fallback (slower, see BACKEND / the install --check output).

Logging: failures only, one short line each, at most one line per reason per
30 s (with a count of the lines held back). Nothing is logged on success.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import ipaddress
import os
import re
import sys
import threading
import time
from collections import OrderedDict
from typing import Callable, Iterable, Optional

SIG_VERSION = "bims-arm-v1"
H_TS = b"x-bims-ts"
H_NONCE = b"x-bims-nonce"
H_KEY_ID = b"x-bims-key-id"
H_SIG = b"x-bims-sig"
H_API_KEY = b"x-api-key"

MAX_BODY_BYTES = 64 * 1024 * 1024
NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
TS_RE = re.compile(r"^\d{1,12}$")
LOG_EVERY_S = 30.0


# ------------------------------------------------------------------ Ed25519 backends

def _pick_backend():
    """(name, verify(pub32, sig64, msg) -> bool, prepare(pub32) -> handle)."""
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

        def prepare(pub: bytes):
            return Ed25519PublicKey.from_public_bytes(pub)

        def verify(handle, sig: bytes, msg: bytes) -> bool:
            try:
                handle.verify(sig, msg)
                return True
            except InvalidSignature:
                return False

        return "cryptography", prepare, verify
    except Exception:  # noqa: BLE001 - any import problem means "not available"
        pass
    try:
        from nacl.exceptions import BadSignatureError
        from nacl.signing import VerifyKey

        def prepare(pub: bytes):
            return VerifyKey(pub)

        def verify(handle, sig: bytes, msg: bytes) -> bool:
            try:
                handle.verify(msg, sig)
                return True
            except BadSignatureError:
                return False

        return "pynacl", prepare, verify
    except Exception:  # noqa: BLE001
        pass
    return "stdlib", _PurePublicKey, _pure_verify


# Stdlib-only Ed25519 verification (RFC 8032 section 5.1.7, cofactorless:
# [S]B == R + [k]A). Speed comes from fixed 4-bit window tables: one for the
# base point (built once) and one per public key (built once per key), so a
# verify is ~128 point additions and no doublings.

_P = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_D2 = 2 * _D % _P
_SQRT_M1 = pow(2, (_P - 1) // 4, _P)
_IDENT = (0, 1, 1, 0)


def _add(p, q):
    x1, y1, z1, t1 = p
    x2, y2, z2, t2 = q
    a = (y1 - x1) * (y2 - x2) % _P
    b = (y1 + x1) * (y2 + x2) % _P
    c = t1 * _D2 * t2 % _P
    d = 2 * z1 * z2 % _P
    e, f, g, h = b - a, d - c, d + c, b + a
    return (e * f % _P, g * h % _P, f * g % _P, e * h % _P)


def _decode_point(s: bytes):
    if len(s) != 32:
        return None
    y = int.from_bytes(s, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    if y >= _P:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    if x2 == 0:
        if sign:
            return None
        x = 0
    else:
        x = pow(x2, (_P + 3) // 8, _P)
        if (x * x - x2) % _P != 0:
            x = x * _SQRT_M1 % _P
        if (x * x - x2) % _P != 0:
            return None
        if (x & 1) != sign:
            x = _P - x
    return (x, y, 1, x * y % _P)


def _window_table(point):
    """table[i][j] = j * 16**i * point, i in 0..63, j in 0..15."""
    table = []
    base = point
    for _ in range(64):
        row = [_IDENT, base]
        for _j in range(2, 16):
            row.append(_add(row[-1], base))
        table.append(row)
        base = _add(row[15], base)  # 16 * base
    return table


def _mul_table(table, k: int):
    acc = _IDENT
    for i in range(64):
        j = (k >> (4 * i)) & 15
        if j:
            acc = _add(acc, table[i][j])
    return acc


def _equal(p, q) -> bool:
    x1, y1, z1, _ = p
    x2, y2, z2, _ = q
    return (x1 * z2 - x2 * z1) % _P == 0 and (y1 * z2 - y2 * z1) % _P == 0


_B_Y = 4 * pow(5, _P - 2, _P) % _P
_B_TABLE = None
_B_LOCK = threading.Lock()


def _base_table():
    global _B_TABLE
    if _B_TABLE is None:
        with _B_LOCK:
            if _B_TABLE is None:
                b = _decode_point(_B_Y.to_bytes(32, "little"))
                _B_TABLE = _window_table(b)
    return _B_TABLE


class _PurePublicKey:
    def __init__(self, pub: bytes):
        a = _decode_point(pub)
        if a is None:
            raise ValueError("not a valid Ed25519 public key")
        self.raw = bytes(pub)
        self.table = _window_table(a)


def _pure_verify(key: "_PurePublicKey", sig: bytes, msg: bytes) -> bool:
    if len(sig) != 64:
        return False
    r = _decode_point(sig[:32])
    if r is None:
        return False
    s = int.from_bytes(sig[32:], "little")
    if s >= _L:
        return False
    k = int.from_bytes(hashlib.sha512(sig[:32] + key.raw + msg).digest(), "little") % _L
    return _equal(_mul_table(_base_table(), s), _add(r, _mul_table(key.table, k)))


BACKEND, _prepare, _verify = _pick_backend()


# ------------------------------------------------------------------ helpers

def key_id_for(pub: bytes) -> str:
    return hashlib.sha256(pub).hexdigest()[:16]


def canonical_string(method: str, path: str, ts: str, nonce: str, key_id: str, body_sha256: str) -> str:
    return "\n".join([SIG_VERSION, method.upper(), path, ts, nonce, key_id, body_sha256])


def parse_public_keys(value: str) -> dict:
    """{key_id: (raw, handle)} from a comma/space separated base64 list. Bad entries are skipped."""
    keys = {}
    for part in re.split(r"[\s,]+", value or ""):
        if not part:
            continue
        try:
            raw = base64.b64decode(part, validate=True)
            if len(raw) != 32:
                raise ValueError("length")
            keys[key_id_for(raw)] = (raw, _prepare(raw))
        except (binascii.Error, ValueError) as e:  # noqa: PERF203
            _log_line("config", f"bims_auth: ignoring a bad BIMS_SIGNING_PUBLIC_KEYS entry ({e.__class__.__name__})")
    return keys


def parse_nets(value: str) -> list:
    nets = []
    for part in re.split(r"[\s,]+", value or ""):
        if not part:
            continue
        try:
            net = ipaddress.ip_network(part, strict=False)
        except ValueError:
            _log_line("config", f"bims_auth: ignoring a bad BIMS_AUTH_KEY_NETS entry {part!r}")
            continue
        if net.is_loopback:
            _log_line("config", f"bims_auth: refusing loopback {part!r} in BIMS_AUTH_KEY_NETS (the tunnel arrives from loopback)")
            continue
        nets.append(net)
    return nets


class NonceCache:
    """Nonces seen in the last `ttl_s`, at most `max_size` (oldest dropped first)."""

    def __init__(self, ttl_s: float, max_size: int = 20000):
        self.ttl_s = ttl_s
        self.max_size = max_size
        self._seen: "OrderedDict[str, float]" = OrderedDict()
        self._lock = threading.Lock()

    def seen_or_add(self, nonce: str, now: float) -> bool:
        with self._lock:
            while self._seen:
                oldest, expiry = next(iter(self._seen.items()))
                if expiry > now and len(self._seen) < self.max_size:
                    break
                self._seen.pop(oldest)
            if nonce in self._seen:
                return True
            self._seen[nonce] = now + self.ttl_s
            return False

    def __len__(self) -> int:
        return len(self._seen)


_log_state: dict = {}
_log_lock = threading.Lock()


def _log_line(reason: str, line: str, now: Optional[float] = None) -> None:
    """One short stderr line, at most one per reason per LOG_EVERY_S."""
    now = time.monotonic() if now is None else now
    with _log_lock:
        last, held = _log_state.get(reason, (-1e18, 0))
        if now - last < LOG_EVERY_S:
            _log_state[reason] = (last, held + 1)
            return
        _log_state[reason] = (now, 0)
    suffix = f" (+{held} held back)" if held else ""
    print(line + suffix, file=sys.stderr, flush=True)


# ------------------------------------------------------------------ verifier

class Verifier:
    def __init__(self, public_keys: str, max_skew_s: float = 60.0, clock: Callable[[], float] = time.time):
        self.keys = parse_public_keys(public_keys)
        self.max_skew_s = float(max_skew_s)
        self.clock = clock
        # A nonce must stay remembered as long as its timestamp could still pass: both sides of the window.
        self.nonces = NonceCache(ttl_s=2 * self.max_skew_s + 1)

    def verify(self, method: str, path: str, headers: dict, body: bytes) -> tuple:
        """(True, "") or (False, reason). `headers` maps lower-case str names to str values."""
        ts = headers.get("x-bims-ts")
        nonce = headers.get("x-bims-nonce")
        key_id = headers.get("x-bims-key-id")
        sig_b64 = headers.get("x-bims-sig")
        if not (ts and nonce and key_id and sig_b64):
            return False, "missing header"
        if not TS_RE.match(ts):
            return False, "bad ts"
        if not NONCE_RE.match(nonce):
            return False, "bad nonce"
        entry = self.keys.get(key_id)
        if entry is None:
            return False, "unknown key"
        now = self.clock()
        if abs(now - int(ts)) > self.max_skew_s:
            return False, "clock skew"
        try:
            sig = base64.b64decode(sig_b64, validate=True)
        except (binascii.Error, ValueError):
            return False, "bad signature"
        if len(sig) != 64:
            return False, "bad signature"
        msg = canonical_string(method, path, ts, nonce, key_id, hashlib.sha256(body).hexdigest()).encode("utf-8")
        if not _verify(entry[1], sig, msg):
            return False, "bad signature"
        # Only a verified nonce is remembered: junk cannot fill the cache.
        if self.nonces.seen_or_add(nonce, now):
            return False, "replayed nonce"
        return True, ""


def _scope_path(scope) -> str:
    raw = scope.get("raw_path")
    path = raw.decode("latin-1") if raw else scope.get("path", "")
    if not raw:
        # No raw_path from the server: re-quote what it decoded (unreserved chars and "/" kept).
        from urllib.parse import quote

        path = quote(path, safe="/:@!$&'()*+,;=-._~")
    qs = scope.get("query_string") or b""
    return path + ("?" + qs.decode("latin-1") if qs else "")


def _headers_without(headers: Iterable, name: bytes) -> list:
    return [(k, v) for (k, v) in headers if k.lower() != name]


class BimsSignatureMiddleware:
    """Pure ASGI middleware; see the module docstring."""

    def __init__(self, app, mode: Optional[str] = None, public_keys: Optional[str] = None,
                 api_key: Optional[Callable[[], Optional[str]]] = None, max_skew_s: Optional[float] = None,
                 key_nets: Optional[str] = None, clock: Callable[[], float] = time.time):
        self.app = app
        mode = (mode if mode is not None else os.environ.get("BIMS_AUTH_MODE", "either")).strip().lower()
        if mode not in ("either", "signed", "off"):
            _log_line("config", f"bims_auth: unknown BIMS_AUTH_MODE {mode!r}, using 'either'")
            mode = "either"
        keys = public_keys if public_keys is not None else os.environ.get("BIMS_SIGNING_PUBLIC_KEYS", "")
        skew = max_skew_s if max_skew_s is not None else float(os.environ.get("BIMS_AUTH_MAX_SKEW_S", "60"))
        self.verifier = Verifier(keys, skew, clock)
        if mode == "signed" and not self.verifier.keys:
            _log_line("config", "bims_auth: BIMS_AUTH_MODE=signed but no BIMS_SIGNING_PUBLIC_KEYS; using 'either'")
            mode = "either"
        self.mode = mode
        self._api_key = api_key or (lambda: os.environ.get("ROBOT_ARM_API_KEY"))
        self.key_nets = parse_nets(key_nets if key_nets is not None else os.environ.get("BIMS_AUTH_KEY_NETS", ""))

    def _strip_key(self, scope) -> bool:
        """Mode "signed": drop the shared key, unless the caller is on a BIMS_AUTH_KEY_NETS network."""
        if self.mode != "signed":
            return False
        client = scope.get("client")
        if client and self.key_nets:
            try:
                addr = ipaddress.ip_address(client[0])
            except ValueError:
                return True
            return not any(addr in net for net in self.key_nets)
        return True

    async def __call__(self, scope, receive, send):
        kind = scope.get("type")
        if self.mode == "off" or kind not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = scope.get("headers") or []
        sig_present = any(k.lower() == H_SIG for k, _ in headers)
        if not sig_present:
            if self._strip_key(scope):
                scope = dict(scope, headers=_headers_without(headers, H_API_KEY))
            return await self.app(scope, receive, send)

        body = b""
        replay: list = []
        too_big = False
        if kind == "http":
            chunks = []
            size = 0
            while True:
                message = await receive()
                replay.append(message)
                if message.get("type") != "http.request":
                    break
                chunk = message.get("body", b"")
                size += len(chunk)
                if size > MAX_BODY_BYTES:
                    too_big = True
                    break
                chunks.append(chunk)
                if not message.get("more_body", False):
                    break
            body = b"".join(chunks)

        if too_big:
            ok, reason = False, "body too large"
        else:
            hmap = {}
            for k, v in headers:
                name = k.decode("latin-1").lower()
                if name.startswith("x-bims-"):
                    hmap[name] = v.decode("latin-1")
            method = scope.get("method", "GET") if kind == "http" else "GET"
            ok, reason = self.verifier.verify(method, _scope_path(scope), hmap, body)

        new_headers = None
        if ok:
            own = self._api_key()
            if own:
                new_headers = _headers_without(headers, H_API_KEY) + [(H_API_KEY, own.encode("latin-1"))]
        else:
            _log_line(reason, f"bims_auth: rejected signature ({reason}) {scope.get('method', 'WS')} {scope.get('path', '')}")
            if self._strip_key(scope):
                new_headers = _headers_without(headers, H_API_KEY)
        if new_headers is not None:
            scope = dict(scope, headers=new_headers)

        if replay:
            pending = replay

            async def replay_receive():
                if pending:
                    return pending.pop(0)
                return await receive()

            return await self.app(scope, replay_receive, send)
        return await self.app(scope, receive, send)

