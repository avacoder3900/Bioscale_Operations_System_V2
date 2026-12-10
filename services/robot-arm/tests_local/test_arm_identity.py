"""Unit tests for arm_identity.py (this Pi's identity + signature on calls to BIMS). Stdlib only:

    python -I services/robot-arm/tests_local/test_arm_identity.py

The interop vector was signed by BIMS's src/lib/server/arm-pi-auth.ts
(signArmPiRequestWith) with a throwaway seed derived from a public string;
src/lib/server/arm-pi-auth.test.ts checks the same vector from the Node side.
"""
import base64
import contextlib
import hashlib
import importlib.util
import io
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "..", "src", "server")

_spec = importlib.util.spec_from_file_location("arm_identity", os.path.join(SERVER, "arm_identity.py"))
ai = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ai)

# Same as VECTOR in src/lib/server/arm-pi-auth.test.ts.
VECTOR = {
    "seed": "ixwDreMTZ3FbuR3cgfMx29CtCfMCO14VyMkCbAf6jMg=",
    "pub": "nbJ/08M0xINMR/AvL39xcKniANRtnyREoX5jqggRFrE=",
    "key_id": "d313b4381bfb0782",
    "sig": "FIaqzodymjXhkUlDSi+o6WAw2kJxPH6apKE4J//W5u96BFOnci8I9hb6ENriGswzIu59lxNWTzjJKHF08hd0Bg==",
    "nonce": "AAAAAAAAAAAAAAAAAAAAAA",
    "ts": 1765400000,
    "url": "https://bims.example.com/api/robot-arm/tunnel",
    "body": b'{"url":"https://alpha-beta.trycloudflare.com"}',
    "device": "arm-pi-2",
}

# RFC 8032 section 7.1, test 1 and 2: (secret seed, public key, message, signature).
RFC = [
    ("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
     "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
     "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
    ("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
     "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
     "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
]


def quiet():
    return contextlib.redirect_stderr(io.StringIO())


class Ed25519Tests(unittest.TestCase):
    def test_stdlib_signer_matches_rfc_8032(self):
        for seed, pub, msg, sig in RFC:
            s = bytes.fromhex(seed)
            self.assertEqual(ai._pure_public(s).hex(), pub)
            self.assertEqual(ai._pure_sign(s, bytes.fromhex(msg)).hex(), sig)

    def test_backend_matches_rfc_8032(self):
        seed, pub, msg, sig = RFC[1]
        self.assertEqual(ai._public(bytes.fromhex(seed)).hex(), pub)
        self.assertEqual(ai._sign(bytes.fromhex(seed), bytes.fromhex(msg)).hex(), sig)


class InteropTests(unittest.TestCase):
    def test_same_signature_as_bims_reference_signer(self):
        seed = base64.b64decode(VECTOR["seed"])
        self.assertEqual(ai.public_key_b64(seed), VECTOR["pub"])
        h = ai.sign_headers(seed, VECTOR["device"], "POST", VECTOR["url"], VECTOR["body"], now=VECTOR["ts"], nonce=VECTOR["nonce"])
        self.assertEqual(h, {
            "x-arm-device": "arm-pi-2",
            "x-arm-ts": "1765400000",
            "x-arm-nonce": VECTOR["nonce"],
            "x-arm-key-id": VECTOR["key_id"],
            "x-arm-sig": VECTOR["sig"],
        })

    def test_stdlib_signer_gives_the_same_signature(self):
        seed = base64.b64decode(VECTOR["seed"])
        msg = ai.canonical_string("POST", "/api/robot-arm/tunnel", "1765400000", VECTOR["nonce"], VECTOR["key_id"], "arm-pi-2",
                                  hashlib.sha256(VECTOR["body"]).hexdigest()).encode()
        self.assertEqual(base64.b64encode(ai._pure_sign(seed, msg)).decode(), VECTOR["sig"])

    def test_signed_path(self):
        self.assertEqual(ai.signed_path("https://h/api/robot-arm/changes"), "/api/robot-arm/changes")
        self.assertEqual(ai.signed_path("https://h/a/b?x=1&y=2"), "/a/b?x=1&y=2")
        self.assertEqual(ai.signed_path("https://h"), "/")

    def test_str_and_none_bodies(self):
        seed = base64.b64decode(VECTOR["seed"])
        a = ai.sign_headers(seed, "d", "POST", "https://h/p", VECTOR["body"].decode(), now=1, nonce="n" * 22)
        b = ai.sign_headers(seed, "d", "POST", "https://h/p", VECTOR["body"], now=1, nonce="n" * 22)
        self.assertEqual(a, b)
        c = ai.sign_headers(seed, "d", "GET", "https://h/p", None, now=1, nonce="n" * 22)
        d = ai.sign_headers(seed, "d", "GET", "https://h/p", b"", now=1, nonce="n" * 22)
        self.assertEqual(c, d)

    def test_fresh_nonce_each_call(self):
        seed = os.urandom(32)
        a = ai.sign_headers(seed, "d", "POST", "https://h/p", b"")
        b = ai.sign_headers(seed, "d", "POST", "https://h/p", b"")
        self.assertNotEqual(a["x-arm-nonce"], b["x-arm-nonce"])
        self.assertRegex(a["x-arm-nonce"], r"^[A-Za-z0-9_-]{16,64}$")


class BimsHeadersTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.key = Path(self.tmp.name) / "robot-arm" / ".arm_device_key"
        ai._key_cache.clear()
        ai._log_state.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def test_no_device_id_means_no_headers(self):
        self.assertEqual(ai.bims_headers("POST", "https://h/p", b"{}", env={}), {})
        self.assertEqual(ai.bims_headers("POST", "https://h/p", b"{}", env={"ARM_DEVICE_ID": "  "}), {})

    def test_device_id_without_key_sends_the_device_only(self):
        env = {"ARM_DEVICE_ID": "robot-arm-pi", "ARM_DEVICE_KEY_FILE": str(self.key)}
        self.assertEqual(ai.bims_headers("POST", "https://h/p", b"{}", env=env), {"x-arm-device": "robot-arm-pi"})

    def test_bad_device_id_sends_nothing(self):
        with quiet():
            self.assertEqual(ai.bims_headers("POST", "https://h/p", b"", env={"ARM_DEVICE_ID": "bad id!"}), {})

    def test_with_key_signs(self):
        pub = ai.write_new_key(self.key)
        env = {"ARM_DEVICE_ID": "arm-pi-2", "ARM_DEVICE_KEY_FILE": str(self.key)}
        h = ai.bims_headers("POST", "https://h/api/robot-arm/tunnel", b'{"url":"x"}', env=env)
        self.assertEqual(set(h), {"x-arm-device", "x-arm-ts", "x-arm-nonce", "x-arm-key-id", "x-arm-sig"})
        self.assertEqual(h["x-arm-key-id"], ai.key_id_for(base64.b64decode(pub)))
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(self.key.stat().st_mode), 0o600)

    def test_write_new_key_never_overwrites(self):
        ai.write_new_key(self.key)
        with self.assertRaises(FileExistsError):
            ai.write_new_key(self.key)

    def test_broken_key_file_sends_the_device_only_and_logs_once(self):
        self.key.parent.mkdir(parents=True)
        self.key.write_text("not a key\n")
        env = {"ARM_DEVICE_ID": "arm-pi-2", "ARM_DEVICE_KEY_FILE": str(self.key)}
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            for _ in range(5):
                self.assertEqual(ai.bims_headers("POST", "https://h/p", b"", env=env), {"x-arm-device": "arm-pi-2"})
        self.assertEqual(err.getvalue().count("\n"), 1)

    def test_key_file_change_is_picked_up(self):
        self.key.parent.mkdir(parents=True)
        s1, s2 = os.urandom(32), os.urandom(32)
        self.key.write_text(base64.b64encode(s1).decode())
        env = {"ARM_DEVICE_ID": "d", "ARM_DEVICE_KEY_FILE": str(self.key)}
        self.assertEqual(ai.load_key(env)[0], s1)
        self.key.write_text(base64.b64encode(s2).decode() + "\n")
        os.utime(self.key, ns=(1, 2_000_000_000_000_000_000))
        self.assertEqual(ai.load_key(env)[0], s2)

    def test_signing_failure_falls_back_to_device_only(self):
        ai.write_new_key(self.key)
        env = {"ARM_DEVICE_ID": "d", "ARM_DEVICE_KEY_FILE": str(self.key)}
        orig = ai._sign
        ai._sign = lambda *_a: (_ for _ in ()).throw(RuntimeError("boom"))
        try:
            with quiet():
                self.assertEqual(ai.bims_headers("POST", "https://h/p", b"", env=env), {"x-arm-device": "d"})
        finally:
            ai._sign = orig


if __name__ == "__main__":
    unittest.main()
