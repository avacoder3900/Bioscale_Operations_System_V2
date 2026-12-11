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
import json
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


def _load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SERVER, f"{name}.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod._arm_identity = ai  # as when the module sits next to arm_identity.py on the Pi
    return mod


class SenderTests(unittest.TestCase):
    """The senders add the identity at send time, over the exact bytes they send."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.key = Path(self.tmp.name) / ".arm_device_key"
        self.seed_pub = ai.write_new_key(self.key)
        self.seed = ai.parse_seed(self.key.read_text())
        ai._key_cache.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def assert_signed(self, headers, method, url, body, device):
        self.assertEqual(headers["x-arm-device"], device)
        again = ai.sign_headers(self.seed, device, method, url, body, now=int(headers["x-arm-ts"]), nonce=headers["x-arm-nonce"])
        self.assertEqual(headers["x-arm-sig"], again["x-arm-sig"])
        self.assertEqual(headers["x-arm-key-id"], ai.key_id_for(base64.b64decode(self.seed_pub)))

    def test_outbox_signs_a_held_entry_when_it_sends_it(self):
        ob = _load("outbox")
        sent = []
        env = {"AGENT_API_KEY": "k", "ARM_DEVICE_ID": "arm-pi-2", "ARM_DEVICE_KEY_FILE": str(self.key)}
        box = ob.Outbox(Path(self.tmp.name) / "outbox", flag=None, sender=lambda m, u, h, b: (sent.append((m, u, h, b)) or (200, b"{}", "")), env=env)
        box.hold("chute_scans", "https://bims.example.com/api/robot-arm/chute-scans", {"scans": [1]}, "x-api-key", "AGENT_API_KEY")
        self.assertEqual(box.flush_once(), "sent")
        method, url, headers, body = sent[0]
        self.assertEqual(headers["x-api-key"], "k")
        self.assert_signed(headers, method, url, body, "arm-pi-2")

    def test_outbox_without_device_id_sends_as_before(self):
        ob = _load("outbox")
        sent = []
        box = ob.Outbox(Path(self.tmp.name) / "outbox", flag=None, sender=lambda m, u, h, b: (sent.append(h) or (200, b"{}", "")), env={"AGENT_API_KEY": "k"})
        box.hold("webhook", "https://bims.example.com/api/robot-arm/webhook", {}, "x-agent-api-key", "AGENT_API_KEY")
        box.flush_once()
        self.assertEqual(sent[0], {"content-type": "application/json", "x-agent-api-key": "k"})

    def test_bims_changes_signs_each_attempt(self):
        bc = _load("bims_changes")
        seen = []

        class Resp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'{"written":1,"rejected":[],"failed":[]}'

        def urlopen(req, timeout=None):
            seen.append(req)
            return Resp()

        keep = {k: os.environ.get(k) for k in ("ARM_DEVICE_ID", "ARM_DEVICE_KEY_FILE", "BIMS_CHANGES_URL", "ROBOT_ARM_API_KEY")}
        os.environ.update(ARM_DEVICE_ID="robot-arm-pi", ARM_DEVICE_KEY_FILE=str(self.key),
                          BIMS_CHANGES_URL="https://bims.example.com/api/robot-arm/changes", ROBOT_ARM_API_KEY="shared")
        orig = bc.urllib.request.urlopen
        bc.urllib.request.urlopen = urlopen
        try:
            self.assertEqual(bc._post([{"key": "x"}])["written"], 1)
        finally:
            bc.urllib.request.urlopen = orig
            for k, v in keep.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        req = seen[0]
        headers = {k.lower(): v for k, v in req.header_items()}
        self.assertEqual(headers["x-api-key"], "shared")
        self.assert_signed(headers, "POST", req.full_url, req.data, "robot-arm-pi")

    def _bims_client(self, env):
        """bims_client.py with a stand-in httpx (not installed here) and a recording client."""
        fake_httpx = type(sys)("httpx")
        fake_httpx.Client = object
        keep_httpx = sys.modules.get("httpx")
        sys.modules["httpx"] = fake_httpx
        try:
            bcm = _load("bims_client")
        finally:
            if keep_httpx is None:
                sys.modules.pop("httpx", None)
            else:
                sys.modules["httpx"] = keep_httpx
        orig = ai.bims_headers
        bcm._arm_identity = type(sys)("arm_identity_env")
        bcm._arm_identity.bims_headers = lambda m, u, b: orig(m, u, b, env=env)
        posts = []
        fail = {"n": 0}

        class Resp:
            def raise_for_status(self):
                if fail["n"]:
                    fail["n"] -= 1
                    raise RuntimeError("HTTP 503")

        class Client:
            def post(self, url, content=None, headers=None, **kw):
                posts.append((url, content, dict(headers or {}), dict(kw)))
                return Resp()

        c = bcm.BimsClient(webhook_url="https://bims.example.com/api/robot-arm/webhook", api_key="agent",
                           pending_dir=Path(self.tmp.name) / "pending", client=Client(), start_worker=False)
        return c, posts, fail

    def test_bims_client_signs_each_webhook_post(self):
        env = {"ARM_DEVICE_ID": "robot-arm-pi", "ARM_DEVICE_KEY_FILE": str(self.key)}
        c, posts, fail = self._bims_client(env)
        fail["n"] = 1  # the first POST fails: the event is kept and sent again on the next drain
        c.send("run-1", {"event_type": "replay.start", "at": "t"})
        c.drain_once()
        c.drain_once()
        self.assertEqual(len(posts), 2)
        for url, body, headers, kw in posts:
            self.assertEqual(kw, {})  # the exact bytes go as content=, never json=
            self.assertEqual(json.loads(body), {"run_id": "run-1", "event": {"event_type": "replay.start", "at": "t", "type": "replay.start"}})
            self.assertEqual(headers["x-agent-api-key"], "agent")
            self.assertEqual(headers["content-type"], "application/json")
            self.assert_signed(headers, "POST", url, body, "robot-arm-pi")
        self.assertNotEqual(posts[0][2]["x-arm-nonce"], posts[1][2]["x-arm-nonce"])

    def test_bims_client_without_device_id_sends_as_before(self):
        c, posts, _ = self._bims_client({})
        c.send("run-1", {"event_type": "task.complete"})
        c.drain_once()
        url, body, headers, _kw = posts[0]
        self.assertEqual(headers, {"content-type": "application/json", "x-agent-api-key": "agent"})
        self.assertEqual(json.loads(body)["event"]["type"], "task.complete")

    def test_bims_report_loads_the_signer_for_bims_changes(self):
        """scripts/bims_report.py (and install_*.py through it) loads bims_changes.py on its own:
        it must still find arm_identity.py next to it, or rows typed by hand go unsigned."""
        import subprocess
        script = os.path.join(HERE, "..", "scripts", "bims_report.py")
        code = ("import importlib.util,sys;"
                "s=importlib.util.spec_from_file_location('bims_report',sys.argv[1]);"
                "m=importlib.util.module_from_spec(s);s.loader.exec_module(m);"
                "print(m.bims_changes._arm_identity is not None and hasattr(m.bims_changes._arm_identity,'bims_headers'))")
        out = subprocess.run([sys.executable, "-I", "-c", code, script], capture_output=True, text=True, timeout=60)
        self.assertEqual(out.stdout.strip(), "True", out.stderr)


class InstallerTests(unittest.TestCase):
    """scripts/install_arm_identity.py on a throwaway copy of the project layout."""

    def setUp(self):
        import shutil
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "robot-arm"
        (self.root / "scripts").mkdir(parents=True)
        (self.root / "src" / "server").mkdir(parents=True)
        shutil.copy(os.path.join(HERE, "..", "scripts", "install_arm_identity.py"), self.root / "scripts")
        shutil.copy(os.path.join(SERVER, "arm_identity.py"), self.root / "src" / "server")
        shutil.copy(os.path.join(SERVER, "outbox.py"), self.root / "src" / "server")
        (self.root / "src" / "server" / "barcode.py").write_text("# an old copy\n")
        self.env = self.root / ".env"
        self.env.write_text("ROBOT_ARM_API_KEY=secret\nBIMS_URL=https://bims.example.com\n")

    def tearDown(self):
        self.tmp.cleanup()

    def run_it(self, *args):
        import subprocess
        r = subprocess.run([sys.executable, "-I", str(self.root / "scripts" / "install_arm_identity.py"), *args],
                           capture_output=True, text=True, cwd=str(self.root))
        return r.returncode, r.stdout + r.stderr

    def test_check_writes_nothing(self):
        code, out = self.run_it("--check", "--device", "robot-arm-pi")
        self.assertEqual(code, 1, out)
        self.assertNotIn("ARM_DEVICE_ID", self.env.read_text())
        self.assertFalse((self.root / ".arm_device_key").exists())

    def test_apply_is_idempotent_and_uninstall_restores(self):
        before = self.env.read_text()
        code, out = self.run_it("--device", "robot-arm-pi")
        self.assertEqual(code, 0, out)
        self.assertIn("barcode.py: OLD copy", out)
        self.assertIn("outbox.py: calls arm_identity", out)
        self.assertNotIn("secret", out)
        text = self.env.read_text()
        self.assertIn("ARM_DEVICE_ID=robot-arm-pi\n", text)
        self.assertIn("ROBOT_ARM_API_KEY=secret", text)
        key = (self.root / ".arm_device_key").read_text()
        pub = ai.public_key_b64(ai.parse_seed(key))
        self.assertIn(f"--device robot-arm-pi --public-key {pub} --apply", out)
        self.assertTrue((self.root / ".env.bak-arm-identity").exists())

        code, out = self.run_it("--device", "robot-arm-pi")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.env.read_text(), text)
        self.assertEqual((self.root / ".arm_device_key").read_text(), key)
        self.assertEqual(self.run_it("--check")[0], 0)

        code, out = self.run_it("--print-public")
        self.assertIn(pub, out)

        code, out = self.run_it("--device", "arm-pi-2")
        self.assertEqual(code, 2, out)
        self.assertIn("BLOCKED", out)

        code, out = self.run_it("--uninstall")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.env.read_text(), before)
        self.assertEqual(self.run_it("--uninstall")[1].strip().splitlines()[-1], "nothing to remove")

    def test_refuses_a_bad_device_id(self):
        code, out = self.run_it("--device", "bad id")
        self.assertEqual(code, 2, out)


if __name__ == "__main__":
    unittest.main()
