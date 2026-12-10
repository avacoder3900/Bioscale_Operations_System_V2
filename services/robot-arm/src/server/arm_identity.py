"""This Pi's identity on its calls to BIMS (ROBOT-ARM-SETS-DESIGN Step 5 + per-Pi keys, 2026-12-10).

Each Robot Arm Set's Pi has its own Ed25519 key. The private half lives only
in this Pi's key file; BIMS stores the public half on the Set row
(robot_arm_sets.armPi.publicKey). Every call this Pi makes to BIMS carries:

    x-arm-device   ARM_DEVICE_ID (Set 1's Pi: robot-arm-pi)
    x-arm-ts       unix seconds
    x-arm-nonce    16 random bytes, base64url
    x-arm-key-id   first 16 hex of sha256(raw public key)
    x-arm-sig      base64 Ed25519 signature of, one field per line (UTF-8):

        arm-bims-v1
        <METHOD>
        <path + "?" + query, as sent; no "?" without a query>
        <x-arm-ts>
        <x-arm-nonce>
        <x-arm-key-id>
        <x-arm-device>
        <sha256 hex of the body>

BIMS side: src/lib/server/arm-pi-auth.ts. BIMS refuses a timestamp more than
60 s off and a nonce it already took. The shared x-api-key is still sent by the
callers, so a BIMS that does not know this key yet still lets Set 1's Pi in.

Config (environment, ~/robot-arm/.env; written by scripts/install_arm_identity.py):
    ARM_DEVICE_ID         this Pi's deviceId. Unset = no identity headers at all (today).
    ARM_DEVICE_KEY_FILE   default ~/robot-arm/.arm_device_key: one line, the base64
                          32-byte private seed, mode 0600. Missing = x-arm-device only.

Stdlib only. Signs with the ``cryptography`` or PyNaCl package when present,
else with the stdlib Ed25519 below (a few ms per call on a Pi; these calls are
rare). Never raises into a caller: on any problem the call goes out as before,
with one log line per reason per minute.

Standalone too: arm_tunnel.py imports it from its own directory.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Optional
from urllib.parse import urlsplit

SIG_VERSION = "arm-bims-v1"
H_DEVICE = "x-arm-device"
H_TS = "x-arm-ts"
H_NONCE = "x-arm-nonce"
H_KEY_ID = "x-arm-key-id"
H_SIG = "x-arm-sig"

DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
DEFAULT_KEY_FILE = Path.home() / "robot-arm" / ".arm_device_key"
LOG_EVERY_S = 60.0


# ------------------------------------------------------------------ logging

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
    print(f"arm_identity: {line}{suffix}", file=sys.stderr, flush=True)


# ------------------------------------------------------------------ Ed25519 (RFC 8032)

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


def _base_point():
    y = 4 * pow(5, _P - 2, _P) % _P
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P != 0:
        x = x * _SQRT_M1 % _P
    if x & 1:
        x = _P - x
    return (x, y, 1, x * y % _P)


_B = _base_point()


def _mul_base(k: int):
    acc, q = _IDENT, _B
    while k:
        if k & 1:
            acc = _add(acc, q)
        q = _add(q, q)
        k >>= 1
    return acc


def _encode(p) -> bytes:
    x, y, z, _ = p
    zi = pow(z, _P - 2, _P)
    x, y = x * zi % _P, y * zi % _P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _secret_scalar(seed: bytes) -> tuple[int, bytes]:
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    return a, h[32:]


def _pure_public(seed: bytes) -> bytes:
    a, _ = _secret_scalar(seed)
    return _encode(_mul_base(a))


def _pure_sign(seed: bytes, msg: bytes) -> bytes:
    a, prefix = _secret_scalar(seed)
    pub = _encode(_mul_base(a))
    r = int.from_bytes(hashlib.sha512(prefix + msg).digest(), "little") % _L
    big_r = _encode(_mul_base(r))
    k = int.from_bytes(hashlib.sha512(big_r + pub + msg).digest(), "little") % _L
    s = (r + k * a) % _L
    return big_r + s.to_bytes(32, "little")


def _pick_backend():
    """(name, public(seed) -> 32 bytes, sign(seed, msg) -> 64 bytes)."""
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

        def public(seed: bytes) -> bytes:
            return Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)

        def sign(seed: bytes, msg: bytes) -> bytes:
            return Ed25519PrivateKey.from_private_bytes(seed).sign(msg)

        return "cryptography", public, sign
    except Exception:  # noqa: BLE001 - any import problem means "not available"
        pass
    try:
        from nacl.signing import SigningKey

        def public(seed: bytes) -> bytes:
            return bytes(SigningKey(seed).verify_key)

        def sign(seed: bytes, msg: bytes) -> bytes:
            return SigningKey(seed).sign(msg).signature

        return "pynacl", public, sign
    except Exception:  # noqa: BLE001
        pass
    return "stdlib", _pure_public, _pure_sign


BACKEND, _public, _sign = _pick_backend()


# ------------------------------------------------------------------ keys

def key_id_for(pub: bytes) -> str:
    return hashlib.sha256(pub).hexdigest()[:16]


def public_key_b64(seed: bytes) -> str:
    return base64.b64encode(_public(seed)).decode("ascii")


def parse_seed(text: str) -> bytes:
    """The 32-byte seed from the key file's text. Raises ValueError when it is not one."""
    try:
        seed = base64.b64decode(text.strip(), validate=True)
    except (binascii.Error, ValueError) as e:
        raise ValueError("key file is not base64") from e
    if len(seed) != 32:
        raise ValueError("key file does not hold a 32-byte Ed25519 seed")
    return seed


def key_file(env=None) -> Path:
    env = os.environ if env is None else env
    p = (env.get("ARM_DEVICE_KEY_FILE") or "").strip()
    return Path(p).expanduser() if p else DEFAULT_KEY_FILE


def write_new_key(path: Path) -> str:
    """Create a key file (mode 0600, never overwriting one) and return its public key (base64)."""
    seed = os.urandom(32)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as f:
        f.write(base64.b64encode(seed).decode("ascii") + "\n")
    return public_key_b64(seed)


_key_cache: dict = {}
_key_lock = threading.Lock()


def load_key(env=None) -> Optional[tuple[bytes, str]]:
    """(seed, key id) from the key file, cached until the file changes; None when there is none."""
    path = key_file(env)
    try:
        st = path.stat()
    except FileNotFoundError:
        return None
    except OSError as e:
        _log_line("keyfile", f"key file {path} not readable ({e.__class__.__name__}); calls go without a signature")
        return None
    stamp = (str(path), st.st_mtime_ns, st.st_size)
    with _key_lock:
        hit = _key_cache.get("key")
        if hit and hit[0] == stamp:
            return hit[1]
    try:
        seed = parse_seed(path.read_text(encoding="ascii", errors="replace"))
        value = (seed, key_id_for(_public(seed)))
    except (OSError, ValueError) as e:
        _log_line("keyfile", f"key file {path} unusable ({e}); calls go without a signature")
        return None
    with _key_lock:
        _key_cache["key"] = (stamp, value)
    return value


# ------------------------------------------------------------------ headers

def signed_path(url: str) -> str:
    """Path + query exactly as urllib/httpx put them on the wire for an ASCII URL."""
    parts = urlsplit(url)
    path = parts.path or "/"
    return path + ("?" + parts.query if parts.query else "")


def canonical_string(method: str, path: str, ts: str, nonce: str, key_id: str, device_id: str, body_sha256: str) -> str:
    return "\n".join([SIG_VERSION, method.upper(), path, ts, nonce, key_id, device_id, body_sha256])


def device_id(env=None) -> Optional[str]:
    env = os.environ if env is None else env
    dev = (env.get("ARM_DEVICE_ID") or "").strip()
    if not dev:
        return None
    if not DEVICE_ID_RE.match(dev):
        _log_line("device", f"ARM_DEVICE_ID {dev!r} is not a valid device id; calls go without identity")
        return None
    return dev


def sign_headers(seed: bytes, dev: str, method: str, url: str, body=b"", now: Optional[float] = None,
                 nonce: Optional[str] = None) -> dict:
    """The five headers for one call (pure; tests use it with a fixed time and nonce)."""
    if body is None:
        body = b""
    elif isinstance(body, str):
        body = body.encode("utf-8")
    key_id = key_id_for(_public(seed))
    ts = str(int(time.time() if now is None else now))
    nonce = nonce or base64.urlsafe_b64encode(os.urandom(16)).rstrip(b"=").decode("ascii")
    msg = canonical_string(method, signed_path(url), ts, nonce, key_id, dev, hashlib.sha256(bytes(body)).hexdigest())
    sig = base64.b64encode(_sign(seed, msg.encode("utf-8"))).decode("ascii")
    return {H_DEVICE: dev, H_TS: ts, H_NONCE: nonce, H_KEY_ID: key_id, H_SIG: sig}


def bims_headers(method: str, url: str, body=b"", env=None) -> dict:
    """Headers to add to one call to BIMS. {} when ARM_DEVICE_ID is unset. Never raises.

    Call it at send time with the exact body bytes (a held outbox entry is signed
    when it is finally sent, so its timestamp is fresh).
    """
    try:
        dev = device_id(env)
    except Exception:  # noqa: BLE001
        return {}
    if not dev:
        return {}
    try:
        key = load_key(env)
        if key is None:
            return {H_DEVICE: dev}
        return sign_headers(key[0], dev, method, url, body)
    except Exception as e:  # noqa: BLE001
        _log_line("sign", f"could not sign a call to BIMS ({e.__class__.__name__}: {e}); sent unsigned")
        return {H_DEVICE: dev}
