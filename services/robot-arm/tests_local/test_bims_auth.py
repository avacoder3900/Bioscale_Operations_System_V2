"""Unit tests for bims_auth.py (BIMS request signatures, ARM-SIGN-1). Stdlib only:

    python -I services/robot-arm/tests_local/test_bims_auth.py
    python -I services/robot-arm/tests_local/test_bims_auth.py --bench   # + time 1000 verifies

The interop vector was signed by BIMS's src/lib/server/arm-signing.ts with a
throwaway key (its private half was discarded).
"""
import asyncio
import base64
import contextlib
import hashlib
import importlib.util
import io
import os
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "..", "src", "server")

_spec = importlib.util.spec_from_file_location("bims_auth", os.path.join(SERVER, "bims_auth.py"))
ba = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ba)

# RFC 8032 section 7.1, tests 1-3: (public key, message, signature).
RFC_VECTORS = [
    ("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
     "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
    ("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
     "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
    ("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
     "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
]

# Signed by arm-signing.ts: POST /ot2/api/runs?timeout_s=10, body below, ts 1765400000.
NODE_PUB = "LmnNGKa7H/IaC5bjHGxBVOtk5rnF0e9IOxjDHm7gfiQ="
NODE_METHOD = "POST"
NODE_PATH = "/ot2/api/runs?timeout_s=10"
NODE_BODY = b'{"data":{"protocolId":"abc"}}'
NODE_TS = 1765400000
NODE_HEADERS = {
    "x-bims-ts": "1765400000",
    "x-bims-nonce": "q83vEjRWeJCrze8SNFZ4kA",
    "x-bims-key-id": "4e2552a51fbe9a5c",
    "x-bims-sig": "g/itAuFGcRge6kqWtu8Y1KI0TwgZQpuNPZsmhz/AJ70ZBds6lj2lRpry6zbfOCNTl8Ga5+tVVu1vK1DdvDMIAQ==",
}


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def verifier(t=NODE_TS):
    return ba.Verifier(NODE_PUB, 60, Clock(t))


class PureEd25519(unittest.TestCase):
    def test_rfc8032_vectors(self):
        for pub, msg, sig in RFC_VECTORS:
            key = ba._PurePublicKey(bytes.fromhex(pub))
            self.assertTrue(ba._pure_verify(key, bytes.fromhex(sig), bytes.fromhex(msg)))
            bad = bytearray(bytes.fromhex(sig))
            bad[0] ^= 1
            self.assertFalse(ba._pure_verify(key, bytes(bad), bytes.fromhex(msg)))
            self.assertFalse(ba._pure_verify(key, bytes.fromhex(sig), bytes.fromhex(msg) + b"x"))

    def test_rejects_s_not_below_l(self):
        pub, msg, sig = RFC_VECTORS[0]
        raw = bytes.fromhex(sig)
        s = int.from_bytes(raw[32:], "little") + ba._L  # same point, non-canonical S
        self.assertFalse(ba._pure_verify(ba._PurePublicKey(bytes.fromhex(pub)), raw[:32] + s.to_bytes(32, "little"), b""))

    def test_rejects_bad_public_key(self):
        # y = p is not canonical.
        with self.assertRaises(ValueError):
            ba._PurePublicKey(((2**255) - 19).to_bytes(32, "little"))

    def test_selected_backend_agrees(self):
        for pub, msg, sig in RFC_VECTORS:
            handle = ba._prepare(bytes.fromhex(pub))
            self.assertTrue(ba._verify(handle, bytes.fromhex(sig), bytes.fromhex(msg)), ba.BACKEND)


class VerifierTests(unittest.TestCase):
    def test_node_signed_request_verifies(self):
        self.assertEqual(verifier().verify(NODE_METHOD, NODE_PATH, dict(NODE_HEADERS), NODE_BODY), (True, ""))

    def test_key_id_matches_bims(self):
        self.assertEqual(ba.key_id_for(base64.b64decode(NODE_PUB)), NODE_HEADERS["x-bims-key-id"])

    def test_tampering_fails(self):
        cases = [
            ("PUT", NODE_PATH, NODE_HEADERS, NODE_BODY),
            (NODE_METHOD, "/ot2/api/runs?timeout_s=11", NODE_HEADERS, NODE_BODY),
            (NODE_METHOD, "/ot2/api/run?timeout_s=10", NODE_HEADERS, NODE_BODY),
            (NODE_METHOD, NODE_PATH, NODE_HEADERS, NODE_BODY + b" "),
            (NODE_METHOD, NODE_PATH, NODE_HEADERS, b""),
            (NODE_METHOD, NODE_PATH, dict(NODE_HEADERS, **{"x-bims-ts": str(NODE_TS + 1)}), NODE_BODY),
            (NODE_METHOD, NODE_PATH, dict(NODE_HEADERS, **{"x-bims-nonce": "AAAAAAAAAAAAAAAAAAAAAA"}), NODE_BODY),
        ]
        for method, path, headers, body in cases:
            self.assertEqual(verifier().verify(method, path, dict(headers), body), (False, "bad signature"), (method, path))

    def test_flipped_signature_bit(self):
        sig = bytearray(base64.b64decode(NODE_HEADERS["x-bims-sig"]))
        sig[40] ^= 4
        h = dict(NODE_HEADERS, **{"x-bims-sig": base64.b64encode(bytes(sig)).decode()})
        self.assertEqual(verifier().verify(NODE_METHOD, NODE_PATH, h, NODE_BODY), (False, "bad signature"))

    def test_header_checks(self):
        v = verifier()
        for name, value, reason in [
            ("x-bims-sig", None, "missing header"),
            ("x-bims-ts", "12.5", "bad ts"),
            ("x-bims-nonce", "short", "bad nonce"),
            ("x-bims-nonce", "has space in it xxxxxxx", "bad nonce"),
            ("x-bims-key-id", "0000000000000000", "unknown key"),
            ("x-bims-sig", "not base64!!", "bad signature"),
            ("x-bims-sig", base64.b64encode(b"x" * 63).decode(), "bad signature"),
        ]:
            h = dict(NODE_HEADERS)
            if value is None:
                h.pop(name)
            else:
                h[name] = value
            self.assertEqual(v.verify(NODE_METHOD, NODE_PATH, h, NODE_BODY), (False, reason), name)

    def test_clock_skew(self):
        for dt, ok in [(60, True), (-60, True), (61, False), (-61, False)]:
            got = verifier(NODE_TS + dt).verify(NODE_METHOD, NODE_PATH, dict(NODE_HEADERS), NODE_BODY)
            self.assertEqual(got, (True, "") if ok else (False, "clock skew"), dt)

    def test_replay_rejected(self):
        v = verifier()
        self.assertTrue(v.verify(NODE_METHOD, NODE_PATH, dict(NODE_HEADERS), NODE_BODY)[0])
        self.assertEqual(v.verify(NODE_METHOD, NODE_PATH, dict(NODE_HEADERS), NODE_BODY), (False, "replayed nonce"))

    def test_bad_signature_does_not_use_up_the_nonce(self):
        v = verifier()
        self.assertFalse(v.verify(NODE_METHOD, NODE_PATH, dict(NODE_HEADERS), b"forged")[0])
        self.assertTrue(v.verify(NODE_METHOD, NODE_PATH, dict(NODE_HEADERS), NODE_BODY)[0])

    def test_bad_key_entries_skipped(self):
        with contextlib.redirect_stderr(io.StringIO()):
            v = ba.Verifier("nope, " + NODE_PUB + ", AAAA", 60, Clock(NODE_TS))
        self.assertEqual(list(v.keys), [NODE_HEADERS["x-bims-key-id"]])


class NonceCacheTests(unittest.TestCase):
    def test_expiry_and_bound(self):
        c = ba.NonceCache(ttl_s=10, max_size=3)
        self.assertFalse(c.seen_or_add("a", 0))
        self.assertTrue(c.seen_or_add("a", 5))
        self.assertFalse(c.seen_or_add("a", 11))  # expired, accepted again
        for n in "bcdef":
            c.seen_or_add(n, 12)
        self.assertLessEqual(len(c), 3)


class Recorder:
    """A stand-in ASGI app: records the scope headers and the body it reads."""

    def __init__(self):
        self.scope = None
        self.body = None

    async def __call__(self, scope, receive, send):
        self.scope = scope
        body = b""
        if scope["type"] == "http":
            while True:
                m = await receive()
                body += m.get("body", b"")
                if not m.get("more_body"):
                    break
        self.body = body

    def header(self, name):
        vals = [v.decode() for k, v in self.scope["headers"] if k.decode().lower() == name]
        return vals[0] if vals else None


def run_mw(mode, headers, body_chunks=(NODE_BODY,), method=NODE_METHOD, path="/ot2/api/runs", qs=b"timeout_s=10",
           client=("203.0.113.9", 5000), key_nets=""):
    app = Recorder()
    with contextlib.redirect_stderr(io.StringIO()):
        mw = ba.BimsSignatureMiddleware(app, mode=mode, public_keys=NODE_PUB, api_key=lambda: "PI-OWN-KEY",
                                        max_skew_s=60, key_nets=key_nets, clock=Clock(NODE_TS))
    msgs = [{"type": "http.request", "body": c, "more_body": i < len(body_chunks) - 1} for i, c in enumerate(body_chunks)]

    async def receive():
        return msgs.pop(0) if msgs else {"type": "http.disconnect"}

    scope = {"type": "http", "method": method, "path": path, "raw_path": path.encode(), "query_string": qs, "client": client,
             "headers": [(k.encode(), v.encode()) for k, v in headers.items()]}
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        asyncio.run(mw(scope, receive, None))
    return app, err.getvalue()


class MiddlewareTests(unittest.TestCase):
    def setUp(self):
        ba._log_state.clear()

    def test_valid_signature_gets_the_pis_key(self):
        app, log = run_mw("either", dict(NODE_HEADERS, **{"x-api-key": "whatever"}), body_chunks=(NODE_BODY[:5], NODE_BODY[5:]))
        self.assertEqual(app.header("x-api-key"), "PI-OWN-KEY")
        self.assertEqual(app.body, NODE_BODY)  # body replayed whole to the app
        self.assertEqual(log, "")  # nothing logged on success

    def test_either_mode_unsigned_untouched(self):
        app, log = run_mw("either", {"x-api-key": "shared"})
        self.assertEqual(app.header("x-api-key"), "shared")
        self.assertEqual(app.body, NODE_BODY)
        self.assertEqual(log, "")

    def test_either_mode_bad_signature_falls_back_to_key(self):
        app, log = run_mw("either", dict(NODE_HEADERS, **{"x-api-key": "shared"}), body_chunks=(b"tampered",))
        self.assertEqual(app.header("x-api-key"), "shared")
        self.assertEqual(app.body, b"tampered")
        self.assertIn("bad signature", log)
        self.assertEqual(len(log.strip().splitlines()), 1)

    def test_signed_mode_strips_key_without_signature(self):
        app, _ = run_mw("signed", {"x-api-key": "shared"})
        self.assertIsNone(app.header("x-api-key"))

    def test_signed_mode_strips_key_with_bad_signature(self):
        app, _ = run_mw("signed", dict(NODE_HEADERS, **{"x-api-key": "shared"}), body_chunks=(b"tampered",))
        self.assertIsNone(app.header("x-api-key"))

    def test_signed_mode_valid_signature_passes(self):
        app, _ = run_mw("signed", dict(NODE_HEADERS))
        self.assertEqual(app.header("x-api-key"), "PI-OWN-KEY")

    def test_signed_mode_key_nets_keep_the_shared_key(self):
        nets = "169.254.0.0/16"
        app, _ = run_mw("signed", {"x-api-key": "shared"}, client=("169.254.42.7", 4000), key_nets=nets)
        self.assertEqual(app.header("x-api-key"), "shared")  # the OT-2 step runner over the cable
        app, _ = run_mw("signed", {"x-api-key": "shared"}, client=("100.64.1.2", 4000), key_nets=nets)
        self.assertIsNone(app.header("x-api-key"))
        app, _ = run_mw("signed", {"x-api-key": "shared"}, client=None, key_nets=nets)
        self.assertIsNone(app.header("x-api-key"))

    def test_loopback_never_a_key_net(self):
        with contextlib.redirect_stderr(io.StringIO()):
            nets = ba.parse_nets("127.0.0.0/8, ::1, junk, 169.254.0.0/16")
        self.assertEqual([str(n) for n in nets], ["169.254.0.0/16"])
        app, _ = run_mw("signed", {"x-api-key": "shared"}, client=("127.0.0.1", 4000), key_nets="127.0.0.0/8")
        self.assertIsNone(app.header("x-api-key"))

    def test_off_mode_does_nothing(self):
        app, log = run_mw("off", dict(NODE_HEADERS, **{"x-api-key": "shared"}), body_chunks=(b"tampered",))
        self.assertEqual(app.header("x-api-key"), "shared")
        self.assertEqual(log, "")

    def test_signed_without_keys_falls_back_to_either(self):
        with contextlib.redirect_stderr(io.StringIO()):
            mw = ba.BimsSignatureMiddleware(Recorder(), mode="signed", public_keys="")
        self.assertEqual(mw.mode, "either")

    def test_failure_log_is_rate_limited(self):
        ba._log_state.clear()
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            for i in range(50):
                ba._log_line("bad signature", "bims_auth: rejected", now=100.0 + i * 0.1)
            ba._log_line("bad signature", "bims_auth: rejected", now=200.0)
        lines = err.getvalue().strip().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertIn("+49 held back", lines[1])

    def test_scope_path_includes_query(self):
        self.assertEqual(ba._scope_path({"raw_path": b"/a%20b", "query_string": b"x=1"}), "/a%20b?x=1")
        self.assertEqual(ba._scope_path({"path": "/a b", "query_string": b""}), "/a%20b")


def bench(n=1000):
    v = ba.Verifier(NODE_PUB, 1e12, Clock(NODE_TS))
    v.verify(NODE_METHOD, NODE_PATH, dict(NODE_HEADERS), NODE_BODY)  # warm (builds tables)
    key = v.keys[NODE_HEADERS["x-bims-key-id"]][1]
    msg = ba.canonical_string(NODE_METHOD, NODE_PATH, NODE_HEADERS["x-bims-ts"], NODE_HEADERS["x-bims-nonce"],
                              NODE_HEADERS["x-bims-key-id"], hashlib.sha256(NODE_BODY).hexdigest()).encode()
    sig = base64.b64decode(NODE_HEADERS["x-bims-sig"])
    t = time.perf_counter()
    for _ in range(n):
        assert ba._verify(key, sig, msg)
    per = (time.perf_counter() - t) / n
    t = time.perf_counter()
    ba._PurePublicKey(base64.b64decode(NODE_PUB))
    table_ms = (time.perf_counter() - t) * 1000
    print(f"backend={ba.BACKEND}: {per * 1e6:.0f} us per verify ({n} runs); per-key table build {table_ms:.0f} ms")


if __name__ == "__main__":
    if "--bench" in sys.argv:
        sys.argv.remove("--bench")
        bench()
    unittest.main()
