"""Unit tests for outbox.py (BIMS messages held during a Step Program run). Stdlib only:

    python -I services/robot-arm/tests_local/test_outbox.py
"""
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "..", "src", "server")

# Stand-ins so barcode.py imports without fastapi/pydantic installed (as in test_barcode.py).
if "fastapi" not in sys.modules:
    try:
        import fastapi  # noqa: F401
    except ImportError:
        fa = types.ModuleType("fastapi")

        class _Router:
            def __init__(self, *a, **k):
                pass

            def _deco(self, *a, **k):
                return lambda f: f

            get = post = _deco

        class HTTPException(Exception):
            def __init__(self, status_code=500, detail=""):
                super().__init__(detail)
                self.status_code = status_code
                self.detail = detail

        fa.APIRouter = _Router
        fa.HTTPException = HTTPException
        fa.Depends = lambda dep=None: dep
        fa.Header = lambda default=None, **k: default
        sys.modules["fastapi"] = fa
if "pydantic" not in sys.modules:
    try:
        import pydantic  # noqa: F401
    except ImportError:
        pd = types.ModuleType("pydantic")
        pd.BaseModel = object
        pd.Field = lambda default=None, **k: default
        sys.modules["pydantic"] = pd


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SERVER, f"{name}.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


sr = load("step_run")
ob = load("outbox")
bc = load("barcode")

ENV = {"AGENT_API_KEY": "agent-secret", "ROBOT_ARM_API_KEY": "arm-secret"}
HOOK = "https://bims.example/api/robot-arm/webhook"
SCANS = "https://bims.example/api/robot-arm/chute-scans"


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class FakeHTTP:
    def __init__(self):
        self.calls = []
        self.answers = []  # (status, body) per call; empty = 200 {}

    def __call__(self, method, url, headers, body, timeout=10.0):
        self.calls.append({"method": method, "url": url, "headers": dict(headers), "body": json.loads(body)})
        if self.answers:
            status, resp = self.answers.pop(0)
        else:
            status, resp = 200, b"{}"
        if status is None:
            return None, b"", "URLError: no route"
        return status, resp, "" if status < 400 else f"HTTP {status}"


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "outbox"
        self.clock = Clock()
        self.flag = sr.StepRunFlag(clock=self.clock)
        self.http = FakeHTTP()
        self.box = self.new_box()
        self._env = {k: os.environ.get(k) for k in ("BIMS_WEBHOOK_URL",)}
        os.environ["BIMS_WEBHOOK_URL"] = HOOK

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def new_box(self):
        return ob.Outbox(self.dir, flag=self.flag, sender=self.http, env=ENV)

    def drain(self, box=None, limit=50):
        box = box or self.box
        out = []
        for _ in range(limit):
            r = box.flush_once()
            out.append(r)
            if r in ("empty", "paused", "retry"):
                break
        return out

    def held_lines(self):
        p = self.dir / "held.jsonl"
        return [json.loads(x) for x in p.read_text(encoding="utf-8").splitlines() if x.strip()] if p.exists() else []


class HoldWhileActive(Base):
    def test_active_flag_appends_in_order_and_sends_nothing(self):
        emitted = []
        emit = ob.hold_webhooks(emitted.append, outbox=self.box)
        self.flag.set("run-1", True, 15)
        for i in range(5):
            emit({"type": f"replay.e{i}", "run_id": "arm-run-7"})
        self.assertEqual(emitted, [])
        self.assertEqual(self.http.calls, [])
        lines = self.held_lines()
        self.assertEqual([e["body"]["event"]["type"] for e in lines], [f"replay.e{i}" for i in range(5)])
        e = lines[0]
        self.assertEqual((e["kind"], e["method"], e["url"], e["key_header"], e["key_env"], e["run_id"]),
                         ("webhook", "POST", HOOK, "x-agent-api-key", "AGENT_API_KEY", "run-1"))
        self.assertEqual(e["body"]["run_id"], "arm-run-7")
        self.assertEqual(self.box.flush_once(), "paused")  # still active: flusher waits
        self.assertEqual(self.http.calls, [])

    def test_no_secret_written_to_disk(self):
        self.flag.set("run-1", True, 15)
        self.box.hold_if_needed("webhook", HOOK, {"run_id": "r", "event": {}}, "x-agent-api-key", "AGENT_API_KEY")
        text = (self.dir / "held.jsonl").read_text(encoding="utf-8")
        self.assertNotIn("agent-secret", text)
        self.assertNotIn("arm-secret", text)

    def test_ttl_expiry_releases_flush(self):
        self.flag.set("run-1", True, 15)
        self.box.hold_if_needed("webhook", HOOK, {"run_id": "r", "event": {"type": "a"}}, "x-agent-api-key", "AGENT_API_KEY")
        self.clock.t += 16  # runner died: flag expires on its own
        self.assertEqual(self.drain(), ["sent", "empty"])


class FlushAfterRun(Base):
    def test_sent_in_order_with_key_at_send_time_then_trimmed(self):
        emit = ob.hold_webhooks(lambda e: self.fail("sent directly"), outbox=self.box)
        self.flag.set("run-1", True, 15)
        for i in range(3):
            emit({"type": f"t{i}", "run_id": "a"})
        self.flag.set("run-1", False)
        self.assertEqual(self.drain(), ["sent", "sent", "sent", "empty"])
        self.assertEqual([c["body"]["event"]["type"] for c in self.http.calls], ["t0", "t1", "t2"])
        c = self.http.calls[0]
        self.assertEqual(c["url"], HOOK)
        self.assertEqual(c["headers"]["x-agent-api-key"], "agent-secret")
        self.assertEqual(c["body"], {"run_id": "a", "event": {"type": "t0", "run_id": "a"}})
        self.assertFalse((self.dir / "held.jsonl").exists())
        self.assertFalse((self.dir / "held.cursor").exists())
        self.assertEqual(self.box.storage()["held_entries"], 0)

    def test_new_messages_queue_behind_held_ones(self):
        emitted = []
        emit = ob.hold_webhooks(emitted.append, outbox=self.box)
        self.flag.set("run-1", True, 15)
        emit({"type": "old", "run_id": "a"})
        self.flag.set("run-1", False)
        emit({"type": "new", "run_id": "a"})  # flag off but "old" not sent yet: held too
        self.assertEqual(emitted, [])
        self.drain()
        self.assertEqual([c["body"]["event"]["type"] for c in self.http.calls], ["old", "new"])
        emit({"type": "later", "run_id": "a"})  # outbox empty again: straight through
        self.assertEqual([e["type"] for e in emitted], ["later"])


class Restart(Base):
    def test_restart_mid_outbox_resumes(self):
        self.flag.set("run-1", True, 15)
        for i in range(4):
            self.box.hold_if_needed("webhook", HOOK, {"run_id": "a", "event": {"type": f"t{i}"}}, "x-agent-api-key", "AGENT_API_KEY")
        self.flag.set("run-1", False)
        self.assertEqual(self.box.flush_once(), "sent")
        self.assertEqual(self.box.flush_once(), "sent")
        # Pi restarts: a fresh process has no flag and re-reads the files.
        self.flag = sr.StepRunFlag(clock=self.clock)
        box2 = self.new_box()
        self.assertEqual(box2.storage()["held_entries"], 2)
        self.assertEqual(self.drain(box2), ["sent", "sent", "empty"])
        self.assertEqual([c["body"]["event"]["type"] for c in self.http.calls], ["t0", "t1", "t2", "t3"])

    def test_torn_last_line_is_parked_not_lost_or_glued(self):
        self.flag.set("run-1", True, 15)
        self.box.hold_if_needed("webhook", HOOK, {"run_id": "a", "event": {"type": "t0"}}, "x-agent-api-key", "AGENT_API_KEY")
        with open(self.dir / "held.jsonl", "ab") as f:
            f.write(b'{"id":"half","kind":"webh')  # power cut mid-write
        box2 = self.new_box()
        box2.hold("webhook", HOOK, {"run_id": "a", "event": {"type": "t1"}}, "x-agent-api-key", "AGENT_API_KEY")
        self.flag.set("run-1", False)
        self.assertEqual(self.drain(box2), ["sent", "parked", "sent", "empty"])
        self.assertEqual([c["body"]["event"]["type"] for c in self.http.calls], ["t0", "t1"])
        parked = (self.dir / "parked.jsonl").read_text(encoding="utf-8")
        self.assertIn("unreadable", parked)


class Failures(Base):
    def hold3(self):
        self.flag.set("run-1", True, 15)
        for i in range(3):
            self.box.hold_if_needed("webhook", HOOK, {"run_id": "a", "event": {"type": f"t{i}"}}, "x-agent-api-key", "AGENT_API_KEY")
        self.flag.set("run-1", False)

    def test_4xx_parks_and_moves_on(self):
        self.hold3()
        self.http.answers = [(200, b"{}"), (409, b'{"error":"run is finalized"}'), (200, b"{}")]
        self.assertEqual(self.drain(), ["sent", "parked", "sent", "empty"])
        rows = [json.loads(x) for x in (self.dir / "parked.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["status"], 409)
        self.assertIn("finalized", rows[0]["reason"])
        self.assertEqual(rows[0]["entry"]["body"]["event"]["type"], "t1")

    def test_5xx_and_network_retry_without_losing_order(self):
        self.hold3()
        self.http.answers = [(503, b"down"), (None, b""), (200, b"{}"), (200, b"{}"), (200, b"{}")]
        self.assertEqual(self.box.flush_once(), "retry")
        self.assertEqual(self.box.flush_once(), "retry")
        self.assertEqual(self.box.storage()["held_entries"], 3)
        self.assertEqual(self.drain(), ["sent", "sent", "sent", "empty"])
        types_sent = [c["body"]["event"]["type"] for c in self.http.calls]
        self.assertEqual(types_sent, ["t0", "t0", "t0", "t1", "t2"])
        self.assertFalse((self.dir / "parked.jsonl").exists())

    def test_auth_errors_retry_not_park(self):
        self.hold3()
        self.http.answers = [(401, b""), (429, b"")]
        self.assertEqual(self.box.flush_once(), "retry")
        self.assertEqual(self.box.flush_once(), "retry")
        self.assertEqual(self.box.storage()["held_entries"], 3)

    def test_missing_key_keeps_entry(self):
        self.hold3()
        box = ob.Outbox(self.dir, flag=self.flag, sender=self.http, env={})
        self.assertEqual(box.flush_once(), "retry")
        self.assertEqual(self.http.calls, [])
        self.assertEqual(box.storage()["held_entries"], 3)

    def test_run_loop_backs_off_then_sends(self):
        self.hold3()
        self.http.answers = [(500, b""), (500, b""), (200, b"{}"), (200, b"{}"), (200, b"{}")]
        waits = []

        def sleep(s):
            waits.append(s)
            return len(waits) >= 3  # stop on the first idle wait after the retries

        self.box.run(sleep=sleep)
        self.assertEqual(waits, [1.0, 2.0, ob.IDLE_POLL_S])
        self.assertEqual(self.box.storage()["held_entries"], 0)


class Storage(Base):
    def test_storage_numbers(self):
        s = self.box.storage()
        self.assertEqual((s["held_bytes"], s["held_entries"]), (0, 0))
        self.assertGreater(s["free_bytes"], 0)
        self.flag.set("run-1", True, 15)
        for i in range(3):
            self.box.hold_if_needed("webhook", HOOK, {"run_id": "a", "event": {"type": f"t{i}"}}, "x-agent-api-key", "AGENT_API_KEY")
        size = (self.dir / "held.jsonl").stat().st_size
        s = self.box.storage()
        self.assertEqual((s["held_bytes"], s["held_entries"]), (size, 3))
        self.assertEqual(set(s), {"free_bytes", "held_bytes", "held_entries"})
        self.flag.set("run-1", False)
        first = len((self.dir / "held.jsonl").read_bytes().splitlines(keepends=True)[0])
        self.box.flush_once()
        s = self.box.storage()
        self.assertEqual((s["held_bytes"], s["held_entries"]), (size - first, 2))

    def test_route_function_reports_service_outbox(self):
        old = ob._OUTBOX
        ob._OUTBOX = self.box
        try:
            self.flag.set("run-1", True, 15)
            self.box.hold("webhook", HOOK, {"run_id": "a", "event": {}}, "x-agent-api-key", "AGENT_API_KEY")
            self.assertEqual(ob.system_storage()["held_entries"], 1)
        finally:
            ob._OUTBOX = old

    def test_route_uses_the_injected_key_check(self):
        import asyncio
        seen = []

        def require_api_key(x_api_key):
            seen.append(x_api_key)
            if x_api_key != "k":
                raise PermissionError("invalid x-api-key")

        old = ob.require_api_key
        ob.require_api_key = require_api_key
        try:
            asyncio.run(ob._key("k"))
            with self.assertRaises(PermissionError):
                asyncio.run(ob._key("wrong"))
        finally:
            ob.require_api_key = old
        self.assertEqual(seen, ["k", "wrong"])


class ChuteScans(Base):
    def setUp(self):
        super().setUp()
        self.posts = []
        self._saved = (bc._outbox, bc._post, bc.PENDING, bc.bims_url)
        bc.PENDING = Path(self.tmp.name) / "pending.jsonl"
        bc._post = lambda rows: (self.posts.append(list(rows)), True)[1]
        bc.bims_url = lambda: SCANS
        bc._outbox = types.SimpleNamespace(get_outbox=lambda: self.box)

    def tearDown(self):
        bc._outbox, bc._post, bc.PENDING, bc.bims_url = self._saved
        super().tearDown()

    def test_inactive_sends_as_before(self):
        self.assertTrue(bc.report_to_bims([{"id": "s1", "ok": True}]))
        self.assertEqual(self.posts, [[{"id": "s1", "ok": True}]])
        self.assertFalse((self.dir / "held.jsonl").exists())

    def test_active_holds_exact_post_then_flushes(self):
        self.flag.set("run-1", True, 15)
        self.assertTrue(bc.report_to_bims([{"id": "s1", "ok": True}]))
        self.assertTrue(bc.report_to_bims([{"id": "s2", "ok": False}]))
        self.assertEqual(self.posts, [])
        e = self.held_lines()[0]
        self.assertEqual((e["kind"], e["url"], e["key_header"], e["key_env"]), ("chute_scans", SCANS, "x-api-key", "ROBOT_ARM_API_KEY"))
        self.assertEqual(set(e["body"]), {"host", "scans"})
        self.flag.set("run-1", False)
        self.http.answers = [(200, b'{"written":1,"duplicates":0,"failed":0}'), (200, b'{"failed":1}'), (200, b"{}")]
        self.assertEqual(self.drain(), ["sent", "retry"])  # BIMS failed a row: kept, like barcode.py
        self.assertEqual(self.drain(), ["sent", "empty"])
        self.assertEqual([c["body"]["scans"][0]["id"] for c in self.http.calls], ["s1", "s2", "s2"])
        self.assertEqual(self.http.calls[0]["headers"]["x-api-key"], "arm-secret")

    def test_url_resolved_at_send_time_when_missing(self):
        bc.bims_url = lambda: None
        self.flag.set("run-1", True, 15)
        bc.report_to_bims([{"id": "s1"}])
        self.flag.set("run-1", False)
        self.assertEqual(self.box.flush_once(), "retry")
        ob.RESOLVERS["chute_scans"] = lambda: SCANS
        try:
            self.assertEqual(self.box.flush_once(), "sent")
        finally:
            ob.RESOLVERS.pop("chute_scans", None)

    def test_no_outbox_module_sends_as_before(self):
        bc._outbox = None
        self.flag.set("run-1", True, 15)
        bc.report_to_bims([{"id": "s1"}])
        self.assertEqual(len(self.posts), 1)


class WebhookInactive(Base):
    def test_inactive_emits_directly_and_writes_nothing(self):
        emitted = []
        emit = ob.hold_webhooks(emitted.append, outbox=self.box)
        emit({"type": "teleop.start", "run_id": "x"})
        self.assertEqual(emitted, [{"type": "teleop.start", "run_id": "x"}])
        self.assertFalse((self.dir / "held.jsonl").exists())
        self.assertEqual(self.http.calls, [])

    def test_wrapping_twice_is_a_no_op(self):
        emit = ob.hold_webhooks(lambda e: None, outbox=self.box)
        self.assertIs(ob.hold_webhooks(emit, outbox=self.box), emit)



class FakeBimsClient:
    """The live Pi's BimsClient surface (fixtures/live_pi_2026-12-09/bims_client.py): send(run_id, record)."""

    def __init__(self, webhook_url=HOOK):
        self.webhook_url = webhook_url
        self.sent = []

    def send(self, run_id, record):
        if not self.webhook_url:
            return
        self.sent.append((run_id, record))


class LiveBimsClient(Base):
    def test_inactive_sends_through_the_client_as_before(self):
        c = FakeBimsClient()
        c.send = ob.hold_bims_client(c, outbox=self.box)
        c.send("arm-1", {"event_type": "replay.start", "run_id": "arm-1"})
        self.assertEqual(c.sent, [("arm-1", {"event_type": "replay.start", "run_id": "arm-1"})])
        self.assertFalse((self.dir / "held.jsonl").exists())

    def test_active_holds_the_exact_bims_client_post_then_flushes_in_order(self):
        c = FakeBimsClient()
        c.send = ob.hold_bims_client(c, outbox=self.box)
        self.flag.set("run-1", True, 15)
        for i in range(3):
            c.send("arm-1", {"event_type": f"replay.e{i}", "run_id": "arm-1", "ts": i})
        self.assertEqual(c.sent, [])
        e = self.held_lines()[0]
        self.assertEqual((e["url"], e["key_header"], e["key_env"]), (HOOK, "x-agent-api-key", "BIMS_API_KEY"))
        # BimsClient._post: event = record with "type" defaulted from "event_type".
        self.assertEqual(e["body"], {"run_id": "arm-1", "event": {"event_type": "replay.e0", "run_id": "arm-1", "ts": 0, "type": "replay.e0"}})
        self.flag.set("run-1", False)
        box = ob.Outbox(self.dir, flag=self.flag, sender=self.http, env={"BIMS_API_KEY": "live-secret"})
        self.assertEqual(self.drain(box), ["sent", "sent", "sent", "empty"])
        self.assertEqual([x["body"]["event"]["type"] for x in self.http.calls], ["replay.e0", "replay.e1", "replay.e2"])
        self.assertEqual(self.http.calls[0]["headers"]["x-agent-api-key"], "live-secret")
        self.assertNotIn("live-secret", json.dumps(self.http.calls[0]["body"]))

    def test_streaming_disabled_stays_a_no_op(self):
        c = FakeBimsClient(webhook_url="")
        c.send = ob.hold_bims_client(c, outbox=self.box)
        self.flag.set("run-1", True, 15)
        c.send("arm-1", {"event_type": "x"})
        self.assertEqual(c.sent, [])
        self.assertFalse((self.dir / "held.jsonl").exists())

    def test_disk_failure_sends_at_once(self):
        c = FakeBimsClient()
        c.send = ob.hold_bims_client(c, outbox=self.box)
        self.flag.set("run-1", True, 15)
        self.box.hold_if_needed = lambda *a, **k: (_ for _ in ()).throw(OSError("No space left on device"))
        c.send("arm-1", {"event_type": "x"})
        self.assertEqual(len(c.sent), 1)

    def test_wrapping_twice_is_a_no_op(self):
        c = FakeBimsClient()
        c.send = ob.hold_bims_client(c, outbox=self.box)
        first = c.send
        self.assertIs(ob.hold_bims_client(c, outbox=self.box), first)


class Installer(unittest.TestCase):
    """install_outbox.py against the live arm-pi copies (fixtures/live_pi_2026-12-09)."""

    FIX = Path(HERE) / "fixtures" / "live_pi_2026-12-09"

    def setUp(self):
        import shutil
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        (root / "scripts").mkdir()
        self.server = root / "src" / "server"
        self.server.mkdir(parents=True)
        self.stage = root / "stage"
        self.stage.mkdir()
        shutil.copy2(Path(HERE, "..", "scripts", "install_outbox.py"), root / "scripts")
        shutil.copy2(self.FIX / "app.py", self.server / "app.py")
        shutil.copy2(self.FIX / "bims_client.py", self.server / "bims_client.py")
        shutil.copy2(Path(SERVER, "step_run.py"), self.server / "step_run.py")
        for m in ("outbox.py", "barcode.py"):
            shutil.copy2(Path(SERVER, m), self.stage / m)
        self.root = root

    def tearDown(self):
        self.tmp.cleanup()

    def run_installer(self, *args):
        import subprocess
        r = subprocess.run([sys.executable, "-I", str(self.root / "scripts" / "install_outbox.py"), "--src", str(self.stage), *args],
                           capture_output=True, text=True)
        return r.returncode, r.stdout

    def test_live_shape_installs_the_bims_client_wrap_once(self):
        rc, out = self.run_installer()
        self.assertEqual(rc, 0, out)
        app = (self.server / "app.py").read_text(encoding="utf-8")
        self.assertIn("from . import outbox as pi_outbox\n", app)
        self.assertTrue(app.endswith("pi_outbox.require_api_key = require_api_key\n"
                                     "app.include_router(pi_outbox.router)\n"
                                     "bims.send = pi_outbox.hold_bims_client(bims)\n"
                                     "pi_outbox.start_flusher()\n"), app[-300:])
        self.assertNotIn("_emit_to_bims", app)
        self.assertEqual((self.server / "bims_client.py").read_bytes(), (self.FIX / "bims_client.py").read_bytes())
        compile(app, "app.py", "exec")
        rc, out = self.run_installer()  # re-run: nothing to do
        self.assertEqual(rc, 0, out)
        self.assertIn("nothing to do", out)

    def test_signed_bims_client_is_known(self):
        """The repo's signed bims_client.py (2026-12-11) installed over the live copy does not block the outbox."""
        import shutil
        shutil.copy2(Path(SERVER, "bims_client.py"), self.server / "bims_client.py")
        rc, out = self.run_installer()
        self.assertEqual(rc, 0, out)
        self.assertIn("[bims_client.py] = known version", out)

    def test_unknown_bims_client_is_blocked(self):
        with open(self.server / "bims_client.py", "a", encoding="utf-8") as f:
            f.write("# changed on the Pi\n")
        rc, out = self.run_installer()
        self.assertEqual(rc, 1, out)
        self.assertIn("BLOCKED", out)
        self.assertNotIn("pi_outbox", (self.server / "app.py").read_text(encoding="utf-8"))

    def test_unknown_live_app_is_blocked(self):
        with open(self.server / "app.py", "a", encoding="utf-8") as f:
            f.write("\n# another installer ran\n")
        rc, out = self.run_installer()
        self.assertEqual(rc, 1, out)
        self.assertIn("BLOCKED", out)
        rc, out = self.run_installer("--force")
        self.assertEqual(rc, 0, out)


if __name__ == "__main__":
    unittest.main()
