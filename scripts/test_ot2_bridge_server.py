"""
Unit tests for the ot2-bridge /bridge job server (OT2-TAILNET-5 S5).

    python -m unittest scripts/test_ot2_bridge_server.py        (repo root)
    py -3 -m unittest scripts/test_ot2_bridge_server.py

Stdlib only. The daemon is imported with importlib (its filename has a dash)
WITHOUT starting main(); pyserial / requests are stubbed if not installed, so
this runs on a dev machine. Nothing here touches a robot, a serial port or BIMS:
BIMS_BASE_URL is blanked, handlers are fakes, and the HTTP server binds an
ephemeral 127.0.0.1 port.
"""
import importlib.util
import json
import logging
import os
import sys
import threading
import time
import types
import unittest
import urllib.error
import urllib.request
from collections import OrderedDict

HERE = os.path.dirname(os.path.abspath(__file__))


def _stub(name: str) -> None:
    if name in sys.modules:
        return
    try:
        __import__(name)
    except ImportError:
        m = types.ModuleType(name)
        m.Serial = object
        m.SerialException = Exception
        m.post = m.request = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("network disabled in tests"))
        sys.modules[name] = m


_stub("serial")
_stub("requests")
_spec = importlib.util.spec_from_file_location("ot2_bridge", os.path.join(HERE, "ot2-bridge.py"))
bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bridge)
bridge.BIMS_BASE_URL = ""  # never report anywhere from tests
bridge.log.setLevel(logging.WARNING)

# ---- Shared test vector: the SAME literal is in src/lib/server/opentrons/bridge-token.test.ts
VECTOR_SECRET = "ot2-bridge-shared-test-vector-secret"
VECTOR_CLAIMS = OrderedDict([
    ("aud", "ot2-bridge"), ("robotId", "robot-test-0001"), ("deviceId", "ot2-b99-bridge"),
    ("kinds", ["sweep", "scan"]), ("sub", "vector-user"), ("iat", 1790000000),
    ("exp", 1790000300), ("jti", "vector-jti-0001"),
])
VECTOR_TOKEN = (
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."
    "eyJhdWQiOiJvdDItYnJpZGdlIiwicm9ib3RJZCI6InJvYm90LXRlc3QtMDAwMSIsImRldmljZUlkIjoib3QyLWI5OS1icmlkZ2UiLCJr"
    "aW5kcyI6WyJzd2VlcCIsInNjYW4iXSwic3ViIjoidmVjdG9yLXVzZXIiLCJpYXQiOjE3OTAwMDAwMDAsImV4cCI6MTc5MDAwMDMwMCwi"
    "anRpIjoidmVjdG9yLWp0aS0wMDAxIn0."
    "OCrG02Thi-nfRaIAHmoUsuE_RzXE3cvB3ZvTLTV0Mo4"
)
DEVICE = "ot2-b99-bridge"
SECRET = "unit-test-secret"


def mint(kinds=("sweep", "deck_scan", "restart_robot_server", "scan"), device=DEVICE, robot="robot-test-0001",
         ttl=300, secret=SECRET, now=None):
    now = int(time.time() if now is None else now)
    return bridge.sign_bridge_token(OrderedDict([
        ("aud", "ot2-bridge"), ("robotId", robot), ("deviceId", device), ("kinds", list(kinds)),
        ("sub", "tester"), ("iat", now), ("exp", now + ttl), ("jti", "t"),
    ]), secret)


class TokenTests(unittest.TestCase):
    NOW = 1790000100  # inside the vector's iat..exp

    def verify(self, token, **kw):
        args = dict(secret=VECTOR_SECRET, device_id=DEVICE, now=self.NOW)
        args.update(kw)
        return bridge.verify_bridge_token(token, **args)

    def assertStatus(self, status, token, **kw):
        with self.assertRaises(bridge.TokenError) as cm:
            self.verify(token, **kw)
        self.assertEqual(cm.exception.status, status, cm.exception.message)

    def test_shared_vector_signs_identically(self):
        self.assertEqual(bridge.sign_bridge_token(VECTOR_CLAIMS, VECTOR_SECRET), VECTOR_TOKEN)

    def test_good_token(self):
        claims = self.verify(VECTOR_TOKEN, kind="sweep")
        self.assertEqual(claims["robotId"], "robot-test-0001")
        self.assertEqual(claims["kinds"], ["sweep", "scan"])
        self.verify(VECTOR_TOKEN, kind="scan", robot_id="robot-test-0001")
        self.verify(VECTOR_TOKEN)  # no kind = health

    def test_expired(self):
        self.verify(VECTOR_TOKEN, now=1790000300 + 29)  # within the 30 s leeway
        self.assertStatus(401, VECTOR_TOKEN, now=1790000300 + 31)

    def test_tampered(self):
        head, body, sig = VECTOR_TOKEN.split(".")
        forged = bridge.sign_bridge_token(
            OrderedDict(list(VECTOR_CLAIMS.items()) + [("kinds", ["restart_robot_server"])]), "wrong-secret")
        self.assertStatus(401, head + "." + forged.split(".")[1] + "." + sig)  # swapped claims
        self.assertStatus(401, head + "." + body + "." + sig[:-2] + ("AA" if sig[-2:] != "AA" else "BB"))
        self.assertStatus(401, VECTOR_TOKEN, secret="another-secret")
        self.assertStatus(401, "not-a-token")
        self.assertStatus(401, "")
        none_head = bridge._b64url_encode(b'{"alg":"none","typ":"JWT"}')
        self.assertStatus(401, none_head + "." + body + ".")

    def test_wrong_robot(self):
        self.assertStatus(403, VECTOR_TOKEN, device_id="ot2-b07-bridge")
        self.assertStatus(403, VECTOR_TOKEN, robot_id="some-other-robot")

    def test_wrong_kind(self):
        self.assertStatus(403, VECTOR_TOKEN, kind="restart_robot_server")

    def test_no_secret(self):
        self.assertStatus(503, VECTOR_TOKEN, secret="")


class CorsTests(unittest.TestCase):
    def test_allowlist(self):
        ok = [
            "https://bioscale-operations-system-mongodb.vercel.app",
            "https://bioscale-operations-system-mongodb-git-feat-ot2-tailnet-direct-brevitest.vercel.app",
            "https://bioscale-operations-system-mongodb-6p44wsg03-brevitest.vercel.app",
            "http://localhost:5173",
            "http://localhost",
        ]
        for o in ok:
            self.assertTrue(bridge.origin_allowed(o), o)
        bad = [
            None, "", "null", "https://evil.example.com",
            "http://bioscale-operations-system-mongodb.vercel.app",           # http
            "https://bioscale-operations-system-mongodb.vercel.app.evil.com",
            "https://brevitest.vercel.app.evil.com",
            "https://evil-brevitest.vercel.app/x",                             # a path is not an origin
            "https://localhost:5173", "http://127.0.0.1:5173", "http://localhost.evil.com",
            "https://ot2-b14.tailf65a70.ts.net",
        ]
        for o in bad:
            self.assertFalse(bridge.origin_allowed(o), o)
        self.assertTrue(bridge.origin_allowed("https://bims.example.org", ("https://bims.example.org",)))


class FakePort:
    port = "/dev/fake-scanner"

    def __init__(self):
        self.lock = threading.Lock()
        self.scans = 0

    def is_open(self):
        return True

    def trigger_and_read(self, timeout_s=None, clamp=True):
        with self.lock:
            self.scans += 1
            return "CART-123", "deadbeef", None


class ServerHarness(unittest.TestCase):
    """Real BridgeJobServer on an ephemeral port, real WorkQueue, fake handlers."""
    secret = SECRET

    def setUp(self):
        self.work = bridge.WorkQueue()
        self.registry = bridge.JobRegistry()
        self.port = FakePort()
        self.ctx = bridge.JobServerContext(work=self.work, port=self.port, secret=self.secret, device_id=DEVICE,
                                           scanner_device_id="ot2-b99-scanner", registry=self.registry)
        self.server = bridge.BridgeJobServer(("127.0.0.1", 0), self.ctx)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = "http://127.0.0.1:{}".format(self.server.server_address[1])
        self.stop = threading.Event()
        self._orig_execute = bridge.execute_command
        self._orig_poll = bridge._poll_command

    def tearDown(self):
        self.stop.set()
        bridge.execute_command = self._orig_execute
        bridge._poll_command = self._orig_poll
        self.server.shutdown()
        self.server.server_close()

    def request(self, method, path, body=None, token=None, origin=None, headers=None):
        h = dict(headers or {})
        if token:
            h["Authorization"] = "Bearer " + token
        if origin:
            h["Origin"] = origin
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                raw = r.read()
                return r.status, (json.loads(raw) if raw else None), dict(r.headers)
        except urllib.error.HTTPError as e:
            raw = e.read()
            e.close()
            return e.code, (json.loads(raw) if raw else None), dict(e.headers)

    def start_worker(self):
        threading.Thread(target=bridge.command_worker_loop, args=(self.port, self.work, self.stop), daemon=True).start()


class AuthAndCorsHttpTests(ServerHarness):
    def test_401_without_token_both_path_forms(self):
        for path in ("/bridge/health", "/health", "/bridge/jobs/abcdefgh"):
            status, body, _ = self.request("GET", path)
            self.assertEqual(status, 401, path)
            self.assertEqual(body["service"], "ot2-bridge")
        status, _, _ = self.request("POST", "/bridge/jobs", {"kind": "sweep", "payload": {}})
        self.assertEqual(status, 401)
        status, _, _ = self.request("POST", "/bridge/scan", {})
        self.assertEqual(status, 401)
        self.assertEqual(self.port.scans, 0)

    def test_bad_and_expired_tokens_are_401(self):
        self.assertEqual(self.request("GET", "/bridge/health", token=mint(secret="nope"))[0], 401)
        self.assertEqual(self.request("GET", "/bridge/health", token=mint(ttl=-120))[0], 401)

    def test_health_with_token(self):
        status, body, _ = self.request("GET", "/bridge/health", token=mint(kinds=()))
        self.assertEqual(status, 200)
        self.assertEqual(body["version"], bridge.VERSION)
        self.assertTrue(body["jobServer"])
        self.assertEqual(body["deviceId"], DEVICE)

    def test_scope_is_403(self):
        self.assertEqual(self.request("GET", "/bridge/health", token=mint(device="ot2-b07-bridge"))[0], 403)
        status, _, _ = self.request("POST", "/bridge/jobs", {"kind": "calibrate_tip", "payload": {}},
                                    token=mint(kinds=("sweep",)))
        self.assertEqual(status, 403)
        self.assertEqual(self.request("POST", "/bridge/scan", {}, token=mint(kinds=("sweep",)))[0], 403)
        self.assertEqual(len(self.work.describe()["waiting"]), 0)

    def test_cors(self):
        origin = "https://bioscale-operations-system-mongodb.vercel.app"
        status, _, h = self.request("OPTIONS", "/bridge/jobs", origin=origin, headers={
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
            "Access-Control-Request-Private-Network": "true"})
        self.assertEqual(status, 204)
        self.assertEqual(h.get("Access-Control-Allow-Origin"), origin)
        self.assertIn("Authorization", h.get("Access-Control-Allow-Headers", ""))
        self.assertEqual(h.get("Access-Control-Allow-Private-Network"), "true")
        # A 401 to an allowed origin is still readable by the page (so it can refresh the token).
        status, _, h = self.request("GET", "/bridge/health", origin=origin)
        self.assertEqual(status, 401)
        self.assertEqual(h.get("Access-Control-Allow-Origin"), origin)
        # A foreign origin: refused, and nothing echoed.
        status, _, h = self.request("OPTIONS", "/bridge/jobs", origin="https://evil.example.com")
        self.assertEqual(status, 403)
        self.assertNotIn("Access-Control-Allow-Origin", h)
        status, _, h = self.request("GET", "/bridge/health", token=mint(), origin="https://evil.example.com")
        self.assertEqual(status, 403)
        self.assertNotIn("Access-Control-Allow-Origin", h)

    def test_test_scan(self):
        status, body, _ = self.request("POST", "/bridge/scan", {"source": "test"}, token=mint(kinds=("scan",)))
        self.assertEqual(status, 200)
        self.assertEqual(body["barcode"], "CART-123")
        self.assertEqual(self.port.scans, 1)


class DisabledServerTests(ServerHarness):
    secret = ""

    def test_503_when_secret_unset(self):
        self.assertEqual(self.request("GET", "/bridge/health", token=mint())[0], 503)
        self.assertEqual(self.request("POST", "/bridge/jobs", {"kind": "sweep"}, token=mint())[0], 503)

    def test_start_job_server_refuses_without_secret(self):
        self.assertIsNone(bridge.start_job_server(self.ctx, port=0))


class SingleWorkerOrderingTests(ServerHarness):
    def install_fake_handlers(self, duration=0.25):
        self.active = 0
        self.max_active = 0
        self.runs = []  # (id, source, start, end)
        lock = threading.Lock()

        def fake_execute(cmd, port):
            with lock:
                self.active += 1
                self.max_active = max(self.max_active, self.active)
            start = time.time()
            direct = bridge._direct_job_for(cmd["_id"]) is not None
            time.sleep(duration)
            with lock:
                self.active -= 1
            self.runs.append((cmd["_id"], "direct" if direct else "queue", start, time.time()))
            if direct:  # the real handlers end with _post_result; routed to the job record
                bridge._post_result(cmd["_id"], {"ok": True, "status": 200, "body": {"done": cmd["kind"]}})

        bridge.execute_command = fake_execute

    def test_queue_command_and_bridge_job_never_overlap(self):
        self.install_fake_handlers()
        handed_out = []

        def fake_poll():
            if not handed_out:
                handed_out.append(1)
                return {"_id": "queue-cmd-000001", "kind": "sweep", "payload": {}}
            time.sleep(0.05)
            return None

        bridge._poll_command = fake_poll
        threading.Thread(target=bridge.command_poll_loop, args=(self.work, self.stop), daemon=True).start()
        self.start_worker()
        status, body, _ = self.request("POST", "/bridge/jobs",
                                       {"kind": "deck_scan", "payload": {"position": {}}, "jobId": "direct-job-0001"},
                                       token=mint())
        self.assertEqual(status, 202)
        self.assertEqual(body["jobId"], "direct-job-0001")

        deadline = time.time() + 5
        while len(self.runs) < 2 and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(len(self.runs), 2, self.runs)
        self.assertEqual(self.max_active, 1)
        (a_id, _, a_start, a_end), (b_id, _, b_start, b_end) = sorted(self.runs, key=lambda r: r[2])
        self.assertLessEqual(a_end, b_start, "the two items overlapped")
        self.assertEqual({r[1] for r in self.runs}, {"queue", "direct"})

        status, job, _ = self.request("GET", "/bridge/jobs/direct-job-0001", token=mint())
        self.assertEqual(status, 200)
        self.assertEqual(job["status"], "completed")
        self.assertEqual(job["result"], {"done": "deck_scan"})

    def test_cancel_before_start_and_duplicate_submit(self):
        self.install_fake_handlers(duration=0.4)
        self.start_worker()
        tok = mint()
        self.assertEqual(self.request("POST", "/bridge/jobs", {"kind": "deck_scan", "jobId": "first-job-01"}, token=tok)[0], 202)
        time.sleep(0.1)  # first is running now
        status, body, _ = self.request("POST", "/bridge/jobs", {"kind": "sweep", "jobId": "second-job-1",
                                                                 "payload": {"sweepRunId": "s1"}}, token=tok)
        self.assertEqual((status, body["position"]), (202, 1))
        # Same jobId again: the existing job comes back; it is never queued twice.
        status, body, _ = self.request("POST", "/bridge/jobs", {"kind": "sweep", "jobId": "second-job-1"}, token=tok)
        self.assertEqual((status, body["duplicate"]), (200, True))
        # A running non-sweep cannot be interrupted.
        self.assertEqual(self.request("POST", "/bridge/jobs/first-job-01/control", {"action": "cancel"}, token=tok)[0], 409)
        status, job, _ = self.request("POST", "/bridge/jobs/second-job-1/control", {"action": "cancel"}, token=tok)
        self.assertEqual((status, job["status"]), (200, "cancelled"))
        time.sleep(0.6)
        self.assertEqual([r[0] for r in self.runs], ["first-job-01"])  # the cancelled sweep never ran
        self.assertEqual(self.request("GET", "/bridge/jobs/nope-nope-1", token=tok)[0], 404)

    def test_queue_commands_do_not_route_to_job_endpoints(self):
        self.assertIsNone(bridge._direct_job_for("anything"))


# ---- Run-integrity guards (2026-09-30) ---------------------------------------
class FakeResp:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body
        self.text = json.dumps(body)

    def json(self):
        return self._body


def runs_listing(status, actions=None, created_at="2026-09-30T12:00:00Z"):
    return FakeResp(200, {"links": {"current": {"href": "/runs/r1"}},
                          "data": [{"id": "r1", "status": status, "actions": actions or [],
                                    "createdAt": created_at}]})


class RunIntegrityTests(unittest.TestCase):
    def setUp(self):
        self._orig = {k: getattr(bridge, k) for k in ("ot2_request", "time", "subprocess")}
        self.calls = []
        self.listing = runs_listing("paused")

        def fake_ot2(method, path, body=None, timeout=None):
            self.calls.append((method, path))
            if method == "GET" and path == "/runs":
                if isinstance(self.listing, Exception):
                    raise self.listing
                return self.listing
            return FakeResp(200, {})
        bridge.ot2_request = fake_ot2

    def tearDown(self):
        for k, v in self._orig.items():
            setattr(bridge, k, v)

    def mutations(self):
        return [c for c in self.calls if c[0] != "GET"]

    # clear_stale_protocol_run: every paused / waiting run is protected
    def test_protocol_pause_is_not_cleared(self):
        # 'tiprack exhausted' = protocol.pause(): paused, NO pause action.
        self.listing = runs_listing("paused", [{"actionType": "play"}])
        with self.assertRaises(bridge.RobotCommandError):
            bridge.clear_stale_protocol_run()
        self.assertEqual(self.mutations(), [])

    def test_waiting_states_are_not_cleared(self):
        for st in ("awaiting-recovery", "blocked-by-open-door", "running", "finishing"):
            self.calls.clear()
            self.listing = runs_listing(st)
            with self.assertRaises(bridge.RobotCommandError, msg=st):
                bridge.clear_stale_protocol_run()
            self.assertEqual(self.mutations(), [], st)

    def test_young_idle_run_is_not_cleared_old_one_is(self):
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.listing = runs_listing("idle", created_at=now_iso)
        with self.assertRaises(bridge.RobotCommandError):
            bridge.clear_stale_protocol_run()
        self.assertEqual(self.mutations(), [])
        self.listing = runs_listing("idle", created_at="2020-01-01T00:00:00Z")
        bridge.clear_stale_protocol_run()
        self.assertIn(("POST", "/runs/r1/actions"), self.mutations())

    # restart guard
    def test_auto_heal_restart_refuses_live_or_unreadable(self):
        ran = []
        bridge.subprocess = types.SimpleNamespace(run=lambda *a, **k: ran.append(a))
        for listing in (runs_listing("paused"), runs_listing("running"), RuntimeError("hung")):
            self.listing = listing
            self.assertFalse(bridge.restart_robot_server("auto-heal test"))
        self.assertEqual(ran, [])

    def test_manual_restart_refuses_readable_live_run_allows_hung(self):
        self.assertEqual(bridge._live_run_blocking_restart(unreadable_blocks=False), "protocol run r1 is paused")
        self.listing = RuntimeError("hung")
        self.assertIsNone(bridge._live_run_blocking_restart(unreadable_blocks=False))
        self.assertIsNotNone(bridge._live_run_blocking_restart(unreadable_blocks=True))
        self.listing = runs_listing("succeeded")
        self.assertIsNone(bridge._live_run_blocking_restart(unreadable_blocks=True))

    # auto_resume idempotency
    def test_initial_pause_already_resumed(self):
        self.assertFalse(bridge._initial_pause_already_resumed({"actions": [{"actionType": "play"}]}))
        self.assertTrue(bridge._initial_pause_already_resumed(
            {"actions": [{"actionType": "play"}, {"actionType": "play"}]}))

    def test_auto_resume_does_not_touch_a_later_protocol_pause(self):
        run = {"status": "paused", "actions": [{"actionType": "play"}, {"actionType": "play"}]}
        orig_fetch, orig_post = bridge._fetch_run, bridge._post_result
        posted = []
        bridge._fetch_run = lambda rid, timeout=6: run
        bridge._post_result = lambda cid, body: posted.append(body)
        bridge.time = types.SimpleNamespace(time=time.time, sleep=lambda s: None)
        try:
            bridge._auto_resume_watch("c1", "r1")
        finally:
            bridge._fetch_run, bridge._post_result = orig_fetch, orig_post
        self.assertEqual(self.mutations(), [])
        self.assertEqual(posted[0]["body"], {"resumed": False, "declined": True})

    def test_auto_resume_detaches_from_the_worker(self):
        job = bridge.DirectJob("ar-job-0001", "auto_resume_run", {"runId": "r1"})
        started = []
        orig_thread = bridge.threading.Thread
        bridge.threading.Thread = lambda target, name=None, daemon=None: types.SimpleNamespace(
            start=lambda: started.append(name))
        bridge._worker_ctx.direct_job = job
        try:
            bridge.execute_auto_resume_run("ar-job-0001", {"runId": "r1"})
        finally:
            bridge._worker_ctx.direct_job = None
            bridge.threading.Thread = orig_thread
        self.assertTrue(job.detached)
        self.assertEqual(len(started), 1)
        self.assertFalse(job.is_terminal())  # its watcher, not the worker, closes it


class DirectProgressCancelTests(unittest.TestCase):
    def setUp(self):
        self._orig = (bridge.BIMS_BASE_URL, bridge.requests)
        bridge.BIMS_BASE_URL = "https://bims.example"

    def tearDown(self):
        bridge.BIMS_BASE_URL, bridge.requests = self._orig

    def report(self, status, body):
        bridge.requests = types.SimpleNamespace(post=lambda *a, **k: FakeResp(status, body))
        job = bridge.DirectJob("sw-job-0001", "sweep", {"sweepRunId": "s1"})
        return bridge._report_direct_progress(job, {"sweepRunId": "s1", "slotsDone": 1})

    def test_wrong_deployment_does_not_cancel(self):
        for st in (401, 404, 500):
            self.assertEqual(self.report(st, {"message": "Not Found"}), (False, False), st)

    def test_explicit_cancel_still_cancels(self):
        self.assertEqual(self.report(409, {"cancelRequested": True, "pauseRequested": False}), (False, True))


class BimsHomeFreshnessTests(unittest.TestCase):
    """gantryHomedAgoS in a sweep payload (robot-arm wax-fill line): a young
    BIMS-side home is adopted into the daemon's freshness tracker so the sweep
    skips its own full home; stale or junk values change nothing."""

    def setUp(self):
        self._last = bridge._last_home_at
        self._send = bridge.send_maintenance_command
        self.sent = []
        bridge.send_maintenance_command = lambda run_id, ct, params, timeout_s=0: self.sent.append((ct, params))
        bridge._last_home_at = 0.0

    def tearDown(self):
        bridge._last_home_at = self._last
        bridge.send_maintenance_command = self._send

    def test_fresh_bims_home_skips_the_sweep_home(self):
        self.assertTrue(bridge.note_bims_home(47))
        self.assertFalse(bridge.home_gantry("mr-1"))
        self.assertEqual(self.sent, [])

    def test_stale_or_junk_values_still_home(self):
        for v in (None, "", "abc", -1, bridge.BIMS_HOME_FRESH_S, 10_000):
            bridge._last_home_at = 0.0
            self.sent.clear()
            self.assertFalse(bridge.note_bims_home(v), v)
            self.assertTrue(bridge.home_gantry("mr-1"), v)
            self.assertEqual(self.sent, [("home", {})], v)

    def test_force_still_homes(self):
        self.assertTrue(bridge.note_bims_home(5))
        self.assertTrue(bridge.home_gantry("mr-1", force=True))
        self.assertEqual(self.sent, [("home", {})])

    def test_never_ages_a_fresher_daemon_home(self):
        bridge._last_home_at = time.time() - 3
        self.assertTrue(bridge.note_bims_home(60))
        self.assertGreater(bridge._last_home_at, time.time() - 10)


class ArmLoopCommandTests(unittest.TestCase):
    """ARM-WAX-LOOP-B §5.5 (ot2-bridge 1.4.0): read_scanner (serial only) and
    write_file (one allowed path, atomic). _post_result is captured, nothing is
    reported; the allowed path is redirected into a temp dir."""

    def setUp(self):
        import tempfile
        self.results = []
        self._post = bridge._post_result
        bridge._post_result = lambda cid, payload: self.results.append((cid, payload)) or True
        self._path = bridge.ARM_LOOP_FILE_PATH
        self.tmpdir = tempfile.mkdtemp(prefix="arm-loop-")
        bridge.ARM_LOOP_FILE_PATH = os.path.join(self.tmpdir, "arm_loop.json")

    def tearDown(self):
        import shutil
        bridge._post_result = self._post
        bridge.ARM_LOOP_FILE_PATH = self._path
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_write_file_writes_only_the_allowed_path_atomically(self):
        rec = {"seq": 2, "loop": "L1", "cart": 1, "action": "fill", "barcode": "f4bb"}
        bridge.execute_write_file("c1", {"path": bridge.ARM_LOOP_FILE_PATH, "json": rec})
        cid, res = self.results[-1]
        self.assertEqual(cid, "c1")
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["body"]["written"], True)
        with open(bridge.ARM_LOOP_FILE_PATH) as f:
            self.assertEqual(json.load(f), rec)
        self.assertEqual(res["body"]["bytes"], os.path.getsize(bridge.ARM_LOOP_FILE_PATH))
        self.assertFalse(os.path.exists(bridge.ARM_LOOP_FILE_PATH + ".tmp"), "temp file must be replaced, not left behind")
        # Overwrite: the next record replaces the file whole.
        rec2 = dict(rec, seq=3, action="end", barcode=None)
        bridge.execute_write_file("c2", {"path": bridge.ARM_LOOP_FILE_PATH, "json": rec2})
        with open(bridge.ARM_LOOP_FILE_PATH) as f:
            self.assertEqual(json.load(f), rec2)

    def test_write_file_refuses_any_other_path_and_non_objects(self):
        for bad in ("/data/other.json", "/etc/passwd", "", "/data/arm_loop.json/../x.json", "arm_loop.json"):
            bridge.execute_write_file("c-bad", {"path": bad, "json": {"seq": 1}})
            cid, res = self.results[-1]
            self.assertFalse(res["ok"], bad)
            self.assertIn("only", res["error"], bad)
        bridge.execute_write_file("c-bad2", {"path": bridge.ARM_LOOP_FILE_PATH, "json": "not an object"})
        self.assertFalse(self.results[-1][1]["ok"])
        self.assertFalse(os.path.exists(bridge.ARM_LOOP_FILE_PATH))

    def test_read_scanner_returns_the_barcode_shape(self):
        port = FakePort()
        bridge.execute_read_scanner("r1", {"timeoutS": 3}, port)
        cid, res = self.results[-1]
        self.assertEqual(cid, "r1")
        self.assertTrue(res["ok"])
        self.assertEqual(res["body"]["barcode"], "CART-123")
        self.assertEqual(res["body"]["raw"], "deadbeef")
        self.assertIsNone(res["body"]["error"])
        self.assertEqual(res["body"]["attempts"], 1)
        self.assertEqual(port.scans, 1)

    def test_read_scanner_no_decode_is_a_null_barcode_after_one_retry(self):
        class SilentPort(FakePort):
            def trigger_and_read(self, timeout_s=None, clamp=True):
                self.scans += 1
                return None, "abcd", "empty payload (ACK only)"
        port = SilentPort()
        bridge.execute_read_scanner("r2", {}, port)
        cid, res = self.results[-1]
        self.assertTrue(res["ok"])
        self.assertIsNone(res["body"]["barcode"])
        self.assertEqual(res["body"]["raw"], "abcd")
        self.assertEqual(res["body"]["attempts"], 2)
        self.assertEqual(port.scans, 2)

    def test_new_kinds_dispatch_and_stay_off_the_direct_job_list(self):
        port = FakePort()
        bridge.execute_command({"_id": "d1", "kind": "read_scanner", "payload": {}}, port)
        self.assertEqual(self.results[-1][0], "d1")
        self.assertEqual(self.results[-1][1]["body"]["barcode"], "CART-123")
        bridge.execute_command({"_id": "d2", "kind": "write_file", "payload": {"path": bridge.ARM_LOOP_FILE_PATH, "json": {"seq": 0, "action": "start"}}}, port)
        self.assertTrue(self.results[-1][1]["ok"])
        self.assertNotIn("read_scanner", bridge.DIRECT_JOB_KINDS)
        self.assertNotIn("write_file", bridge.DIRECT_JOB_KINDS)


class ScanAtPauseTests(unittest.TestCase):
    """ot2-bridge 1.5.0: scan_at_pause watches the run locally and reads the
    scanner the moment it pauses at 'ARM AT_SCAN <cart>'. Run inline (_sync)."""

    def setUp(self):
        self.results = []
        self._post = bridge._post_result
        bridge._post_result = lambda cid, payload: self.results.append((cid, payload)) or True
        self._fetch = bridge._fetch_run
        self._msg = bridge._current_pause_message
        self._poll = bridge.SCAN_AT_PAUSE_POLL_S
        bridge.SCAN_AT_PAUSE_POLL_S = 0.005

    def tearDown(self):
        bridge._post_result = self._post
        bridge._fetch_run = self._fetch
        bridge._current_pause_message = self._msg
        bridge.SCAN_AT_PAUSE_POLL_S = self._poll

    def _script(self, states):
        """Each poll of the run advances through (status, pause message); the last state repeats."""
        it = iter(states)
        cur = {"v": states[0]}

        def fetch(run_id, timeout=6):
            try:
                cur["v"] = next(it)
            except StopIteration:
                pass
            return {"status": cur["v"][0]}

        bridge._fetch_run = fetch
        bridge._current_pause_message = lambda run_id: cur["v"][1]

    def _run(self, payload, port=None):
        port = port or FakePort()
        bridge.execute_scan_at_pause("s1", payload, port, _sync=True)
        cid, res = self.results[-1]
        self.assertEqual(cid, "s1")
        return res, port

    def test_reads_the_scanner_once_the_run_pauses_at_scan(self):
        self._script([("running", None), ("running", None), ("paused", "ARM AT_SCAN 2")])
        res, port = self._run({"runId": "r", "cart": 2, "pauseTimeoutS": 5, "scanTimeoutS": 3})
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["body"]["barcode"], "CART-123")
        self.assertEqual(res["body"]["raw"], "deadbeef")
        self.assertEqual(res["body"]["pause"], "ARM AT_SCAN 2")
        self.assertEqual(res["body"]["runStatus"], "paused")
        self.assertEqual(port.scans, 1)

    def test_waits_through_the_park_and_another_carts_scan(self):
        self._script([("paused", "ARM PARKED 2"), ("running", None), ("paused", "ARM AT_SCAN 1"), ("paused", "ARM AT_SCAN 2")])
        res, port = self._run({"runId": "r", "cart": 2, "pauseTimeoutS": 5})
        self.assertEqual(res["body"]["barcode"], "CART-123")
        self.assertEqual(res["body"]["pause"], "ARM AT_SCAN 2")
        self.assertEqual(port.scans, 1)

    def test_run_end_foreign_pause_and_timeout_read_nothing(self):
        self._script([("running", None), ("failed", None)])
        res, port = self._run({"runId": "r", "cart": 1, "pauseTimeoutS": 5})
        self.assertIsNone(res["body"]["barcode"])
        self.assertIsNone(res["body"]["pause"])
        self.assertIn("ended failed", res["body"]["error"])
        self.assertEqual(port.scans, 0)

        self._script([("paused", "TIP TRACKER: tiprack exhausted")])
        res, port = self._run({"runId": "r", "cart": 1, "pauseTimeoutS": 5})
        self.assertIsNone(res["body"]["pause"])
        self.assertIn("paused at", res["body"]["error"])
        self.assertEqual(port.scans, 0)

        self._script([("running", None)])
        res, port = self._run({"runId": "r", "cart": 1, "pauseTimeoutS": 0.05})
        self.assertIsNone(res["body"]["pause"])
        self.assertIn("did not reach ARM AT_SCAN 1", res["body"]["error"])
        self.assertEqual(port.scans, 0)

    def test_requires_run_and_cart_and_is_dispatched(self):
        bridge.execute_scan_at_pause("bad", {}, FakePort(), _sync=True)
        self.assertFalse(self.results[-1][1]["ok"])
        self.assertIn("required", self.results[-1][1]["error"])
        bridge.execute_command({"_id": "d1", "kind": "scan_at_pause", "payload": {"runId": "r"}}, FakePort())
        self.assertEqual(self.results[-1][0], "d1")
        self.assertIn("required", self.results[-1][1]["error"])
        self.assertNotIn("scan_at_pause", bridge.DIRECT_JOB_KINDS)


class RestartWindowTests(unittest.TestCase):
    """1.6.0: a manual restart answers at once and runs on its own thread; while
    it is in flight the heartbeat says so, robot-bound commands are refused
    immediately (B14 2026-11-03: they used to expire in the queue) and a second
    press is told the boot is already under way."""

    def setUp(self):
        names = ("ot2_request", "subprocess", "_post_result", "_unit_main_pid", "_live_run_blocking_restart",
                 "RESTART_POLL_S", "RESTART_SETTLE_S")
        self._orig = {k: getattr(bridge, k) for k in names}
        self.results, self.ran = [], []
        bridge._post_result = lambda cid, payload: self.results.append((cid, payload)) or True

        def fake_run(args, **k):
            self.ran.append(list(args))
            return types.SimpleNamespace(stdout="inactive\n" if "is-active" in args else "", returncode=0)
        bridge.subprocess = types.SimpleNamespace(run=fake_run)
        pids = iter([100, 200])  # old pid, then the new process
        bridge._unit_main_pid = lambda: next(pids, 200)
        bridge._live_run_blocking_restart = lambda unreadable_blocks: None
        self.health_ok = True  # a test flips this to hold the fake robot "down" mid-boot

        def fake_ot2(method, path, body=None, timeout=None):
            if not self.health_ok:
                raise RuntimeError("connection refused")
            return FakeResp(200, {})
        bridge.ot2_request = fake_ot2
        bridge.RESTART_POLL_S = 0.01
        bridge.RESTART_SETTLE_S = 0.0
        bridge._end_restart()

    def tearDown(self):
        bridge._end_restart()
        for k, v in self._orig.items():
            setattr(bridge, k, v)

    def test_manual_restart_answers_at_once_and_boots_in_the_background(self):
        self.assertIsNone(bridge.engine_health()["restarting"])
        self.health_ok = False  # the new server is not answering yet
        bridge.execute_restart_robot_server("c1")
        cid, payload = self.results[0]
        self.assertEqual(cid, "c1")
        self.assertTrue(payload["body"]["restarted"] and payload["body"]["async"])
        self.assertIsNotNone(bridge.restart_state())  # visible to the heartbeat right away
        self.assertIsNotNone(bridge.engine_health()["restarting"])
        time.sleep(0.05)  # the thread has issued the restart and is polling /health
        self.assertIsNotNone(bridge.restart_state())
        self.health_ok = True  # the new process answers
        for _ in range(200):  # the thread sees it and clears the state
            if bridge.restart_state() is None:
                break
            time.sleep(0.02)
        self.assertIsNone(bridge.restart_state())
        self.assertIn(["systemctl", "restart", "--no-block", "opentrons-robot-server"], self.ran)
        self.assertNotIn(["systemctl", "restart", "opentrons-robot-server"], self.ran)

    def test_robot_bound_commands_and_a_second_press_are_refused_while_restarting(self):
        bridge._begin_restart("test")
        calls = []
        bridge.ot2_request = lambda *a, **k: calls.append(a) or FakeResp(200, {})
        bridge.execute_command({"_id": "h1", "kind": "http", "request": {"method": "GET", "path": "/runs"}}, None)
        self.assertEqual(calls, [])
        self.assertFalse(self.results[-1][1]["ok"])
        self.assertIn("restarting", self.results[-1][1]["error"])
        self.assertEqual(bridge.engine_health()["restarting"]["reason"], "test")
        bridge.execute_restart_robot_server("c2")
        body = self.results[-1][1]["body"]
        self.assertTrue(body["alreadyStarting"])
        self.assertFalse(body["restarted"])
        self.assertEqual([a for a in self.ran if "restart" in a], [])

    def test_a_dead_restart_watcher_stops_reporting_after_the_boot_window(self):
        bridge._begin_restart("test")
        with bridge._RESTART_LOCK:
            bridge._RESTART["since"] = time.time() - bridge.RESTART_BOOT_MAX_S - 60
        self.assertIsNone(bridge.restart_state())


class ArmPiScanTests(unittest.TestCase):
    """ot2-bridge 1.7.0: the OPTIONAL barcode over the arm Pi's cable (ARM_PI_URLS)."""

    def setUp(self):
        self._urls = bridge.ARM_PI_URLS
        self._sess = bridge._arm_pi_session
        self._fetch = bridge._fetch_run
        self._msg = bridge._current_pause_message
        self._scan = bridge.scan_with_retry

    def tearDown(self):
        bridge.ARM_PI_URLS = self._urls
        bridge._arm_pi_session = self._sess
        bridge._fetch_run = self._fetch
        bridge._current_pause_message = self._msg
        bridge.scan_with_retry = self._scan

    def test_off_without_arm_pi_urls(self):
        bridge.ARM_PI_URLS = ()
        bridge._arm_pi_session = lambda: (_ for _ in ()).throw(AssertionError("no session when off"))
        stop = threading.Event()
        bridge.arm_pi_scan_loop(None, stop)  # returns at once, touches nothing

    def test_scans_on_request_and_posts_back(self):
        bridge.ARM_PI_URLS = ("http://pi:8000",)
        stop = threading.Event()
        posts = []

        class Resp:
            def __init__(self, code, body=None):
                self.status_code = code
                self._b = body

            def json(self):
                return self._b

            def raise_for_status(self):
                pass

        gets = iter([Resp(200, {"req_id": "r1", "run_id": "run-1", "cart": 2}), Resp(204)])

        class Sess:
            trust_env = True

            def get(self, url, params=None, timeout=None):
                try:
                    return next(gets)
                except StopIteration:
                    stop.set()
                    return Resp(204)

            def post(self, url, json=None, timeout=None):
                posts.append((url, json))
                return Resp(200, {})

        bridge._arm_pi_session = lambda: Sess()
        bridge._fetch_run = lambda run_id, timeout=6: {"status": "paused"}
        bridge._current_pause_message = lambda run_id: "ARM AT_SCAN 2"
        bridge.scan_with_retry = lambda port, t, r: {"barcode": "abc123", "rawPayload": "abc123", "error": None, "attempts": 1}
        bridge.arm_pi_scan_loop(None, stop)
        results = [b for u, b in posts if u.endswith("/ot2/loop/scan")]
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["barcode"], "abc123")
        self.assertEqual((results[0]["run_id"], results[0]["cart"], results[0]["pause"]), ("run-1", 2, "ARM AT_SCAN 2"))
        self.assertTrue(any(u.endswith("/ot2/loop/scanner-hello") for u, _ in posts))

    def test_refuses_to_scan_when_not_at_the_scan_pause(self):
        bridge.ARM_PI_URLS = ("http://pi:8000",)
        stop = threading.Event()
        posts = []
        scanned = []

        class Resp:
            def __init__(self, code, body=None):
                self.status_code = code
                self._b = body

            def json(self):
                return self._b

            def raise_for_status(self):
                pass

        gets = iter([Resp(200, {"req_id": "r2", "run_id": "run-1", "cart": 3})])

        class Sess:
            trust_env = True

            def get(self, url, params=None, timeout=None):
                try:
                    return next(gets)
                except StopIteration:
                    stop.set()
                    return Resp(204)

            def post(self, url, json=None, timeout=None):
                posts.append((url, json))
                return Resp(200, {})

        bridge._arm_pi_session = lambda: Sess()
        bridge._fetch_run = lambda run_id, timeout=6: {"status": "running"}
        bridge._current_pause_message = lambda run_id: None
        bridge.scan_with_retry = lambda *a: scanned.append(1)
        real_wait = bridge._wait_at_scan
        bridge._wait_at_scan = lambda run_id, cart, max_s=3.0: real_wait(run_id, cart, max_s=0.05)
        try:
            bridge.arm_pi_scan_loop(None, stop)
        finally:
            bridge._wait_at_scan = real_wait
        self.assertEqual(scanned, [])
        res = [b for u, b in posts if u.endswith("/ot2/loop/scan")]
        self.assertEqual(len(res), 1)
        self.assertIn("not paused at ARM AT_SCAN 3", res[0]["error"])


class StepRunSkipTests(unittest.TestCase):
    """1.7.1: while the step runner's marker is fresh the heartbeat skips GET /runs."""

    class _R:
        def __init__(self, status, body):
            self.status_code = status
            self._body = body

        def json(self):
            return self._body

    RUNS = {"links": {"current": {"href": "/runs/run-a"}},
            "data": [{"id": "run-old", "status": "succeeded"}, {"id": "run-a", "status": "paused"}]}

    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.calls = []
        self.maint = (404, {})
        self.real_request = bridge.ot2_request
        self.real_marker = bridge.STEP_RUN_MARKER
        self.real_last = dict(bridge._LAST_HEARTBEAT)
        bridge.STEP_RUN_MARKER = os.path.join(self.tmp, "ot2-step-run-active")

        def fake(method, path, body=None, timeout=None):
            self.calls.append((method, path))
            if path == "/runs":
                return self._R(200, self.RUNS)
            if path == bridge.MAINT_CURRENT_RUN:
                return self._R(*self.maint)
            raise AssertionError("unexpected " + path)
        bridge.ot2_request = fake

    def tearDown(self):
        import shutil
        bridge.ot2_request = self.real_request
        bridge.STEP_RUN_MARKER = self.real_marker
        bridge._LAST_HEARTBEAT.clear()
        bridge._LAST_HEARTBEAT.update(self.real_last)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _marker(self, age_s=0.0):
        with open(bridge.STEP_RUN_MARKER, "w") as f:
            f.write("{}")
        t = time.time() - age_s
        os.utime(bridge.STEP_RUN_MARKER, (t, t))

    def test_no_marker_reads_runs_as_before(self):
        out = bridge.engine_health()
        self.assertEqual(self.calls, [("GET", "/runs"), ("GET", bridge.MAINT_CURRENT_RUN)])
        self.assertEqual(out, {"engineOk": True, "protocolRun": "paused", "maintenanceRun": None, "restarting": None})

    def test_fresh_marker_skips_runs(self):
        self._marker(age_s=3)
        self.maint = (200, {"data": {"id": "m1", "status": "idle"}})
        bridge._LAST_HEARTBEAT["metadata"] = {"engine": {"protocolRun": "stopped"}}
        out = bridge.engine_health()
        self.assertEqual(self.calls, [("GET", bridge.MAINT_CURRENT_RUN)])
        self.assertEqual(out, {"engineOk": True, "protocolRun": "stopped", "maintenanceRun": "idle",
                               "stepRun": True, "restarting": None})

    def test_fresh_marker_before_any_heartbeat_reports_no_protocol_run(self):
        self._marker()
        bridge._LAST_HEARTBEAT["metadata"] = None
        out = bridge.engine_health()
        self.assertIsNone(out["protocolRun"])
        self.assertNotIn(("GET", "/runs"), self.calls)

    def test_hung_engine_still_reads_hung_during_a_step_run(self):
        self._marker()
        self.maint = (500, {})
        self.assertFalse(bridge.engine_health()["engineOk"])

    def test_stale_marker_reads_runs(self):
        self._marker(age_s=16)  # a runner that died without deleting it
        self.assertFalse(bridge.step_run_active())
        bridge.engine_health()
        self.assertIn(("GET", "/runs"), self.calls)

    def test_future_marker_reads_runs(self):
        self._marker(age_s=-3600)
        self.assertFalse(bridge.step_run_active())

    def test_freshness_window(self):
        self._marker()
        now = os.path.getmtime(bridge.STEP_RUN_MARKER)
        self.assertTrue(bridge.step_run_active(now=now + 14.9))
        self.assertFalse(bridge.step_run_active(now=now + 15.0))

    def test_run_guards_still_read_runs_during_a_step_run(self):
        # Restart / maintenance-run guards are rare and protect live runs: never skipped.
        self._marker()
        run = bridge._read_current_protocol_run()
        self.assertEqual(run["id"], "run-a")
        self.assertEqual(self.calls, [("GET", "/runs")])


class TriggerPauseTests(unittest.TestCase):
    """1.7.2: the legacy trigger loop sends no POST /api/agent/scanner/triggers
    while the step runner's marker is fresh, valid and not past 'until'."""

    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.posts = []
        self.saved = {k: getattr(bridge, k) for k in (
            "STEP_RUN_MARKER", "TRIGGER_POLL_INTERVAL", "STEP_RUN_TRIGGER_PAUSE_S", "BIMS_BASE_URL")}
        self.real_post = bridge.requests.post
        bridge.STEP_RUN_MARKER = os.path.join(self.tmp, "ot2-step-run-active")
        bridge.TRIGGER_POLL_INTERVAL = 0.01
        bridge.STEP_RUN_TRIGGER_PAUSE_S = 0.01
        bridge.BIMS_BASE_URL = "http://bims.test"
        bridge._TRIGGER_PAUSE.update({"paused": False, "runId": None})

        def post(url, headers=None, data=None, timeout=None, **kw):
            self.posts.append(url)
            return FakeResp(200, {"triggers": []})
        bridge.requests.post = post

    def tearDown(self):
        import shutil
        for k, v in self.saved.items():
            setattr(bridge, k, v)
        bridge.requests.post = self.real_post
        bridge._TRIGGER_PAUSE.update({"paused": False, "runId": None})
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _marker(self, body, age_s=0.0):
        with open(bridge.STEP_RUN_MARKER, "w") as f:
            f.write(body if isinstance(body, str) else json.dumps(body))
        t = time.time() - age_s
        os.utime(bridge.STEP_RUN_MARKER, (t, t))

    def _active(self, run_id="run-1"):
        now = time.time()
        return {"runId": run_id, "pid": 1, "at": now, "until": now + 15}

    def _trigger_posts(self):
        return [u for u in self.posts if u.endswith("/api/agent/scanner/triggers")]

    def _run_loop(self, seconds, during=None):
        stop = threading.Event()
        th = threading.Thread(target=bridge.trigger_loop, args=(FakePort(), stop), daemon=True)
        th.start()
        time.sleep(seconds)
        if during:
            during()
            time.sleep(seconds)
        stop.set()
        th.join(2)
        self.assertFalse(th.is_alive())

    def test_active_marker_sends_no_trigger_post(self):
        self._marker(self._active())
        self._run_loop(0.2)
        self.assertEqual(self._trigger_posts(), [])

    def test_no_marker_polls_as_before(self):
        self._run_loop(0.2)
        self.assertGreater(len(self._trigger_posts()), 2)

    def test_stale_marker_polls(self):
        self._marker(self._active(), age_s=16)  # a runner that crashed without deleting it
        self._run_loop(0.2)
        self.assertGreater(len(self._trigger_posts()), 2)

    def test_until_passed_polls(self):
        now = time.time()
        self._marker({"runId": "run-1", "at": now - 20, "until": now - 5})
        self._run_loop(0.2)
        self.assertGreater(len(self._trigger_posts()), 2)

    def test_garbled_marker_polls(self):
        for body in ("{not json", "[1, 2]", "", json.dumps({"runId": "r", "until": "soon"})):
            self.posts[:] = []
            self._marker(body)
            self.assertIsNone(bridge.step_run_pauses_triggers(), body)
            self._run_loop(0.1)
            self.assertGreater(len(self._trigger_posts()), 1, body)

    def test_far_future_until_still_bounded_by_mtime(self):
        now = time.time()
        self._marker({"runId": "run-1", "until": now + 10 ** 6}, age_s=16)
        self.assertIsNone(bridge.step_run_pauses_triggers())

    def test_marker_without_until_pauses(self):
        self._marker({"runId": "run-old"})  # a 0.4.1 runner's marker
        self.assertEqual(bridge.step_run_pauses_triggers(), "run-old")

    def test_resumes_after_marker_removed_and_logs_once_each_way(self):
        self._marker(self._active("run-9"))
        with self.assertLogs(bridge.log, level="INFO") as cm:
            bridge.log.setLevel(logging.INFO)
            try:
                self._run_loop(0.2, during=lambda: (
                    self.assertEqual(self._trigger_posts(), []), os.remove(bridge.STEP_RUN_MARKER)))
            finally:
                bridge.log.setLevel(logging.WARNING)
        self.assertGreater(len(self._trigger_posts()), 2)
        paused = [m for m in cm.output if "trigger poll paused" in m]
        resumed = [m for m in cm.output if "trigger poll resumed" in m]
        self.assertEqual(len(paused), 1)
        self.assertEqual(len(resumed), 1)
        self.assertIn("run-9", paused[0])

    def test_other_loops_keep_their_own_pause_state(self):
        # 1.7.3: the long-poll and heartbeat pause too, each with its own state/log line.
        import inspect
        for fn in (bridge.command_poll_loop, bridge.heartbeat_loop):
            self.assertNotIn("_trigger_poll_paused", inspect.getsource(fn))
        self.assertIn("_command_poll_paused", inspect.getsource(bridge.command_poll_loop))
        self.assertIn("_heartbeat_quiet", inspect.getsource(bridge.heartbeat_loop))


class QuietBase(unittest.TestCase):
    """1.7.3 shared setup: a temp marker + journal dir, a fake BIMS."""

    SAVED = ("STEP_RUN_MARKER", "STEP_RUN_POLL_PAUSE_S", "BIMS_BASE_URL", "HEARTBEAT_INTERVAL",
             "HELD_SAMPLE_GAP_S", "HELD_BACKOFF_MIN_S", "BRIDGE_DEVICE_ID", "_HELD",
             "robot_health", "engine_health", "collect_link_telemetry")

    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.saved = {k: getattr(bridge, k) for k in self.SAVED}
        self.real_post = bridge.requests.post
        bridge.STEP_RUN_MARKER = os.path.join(self.tmp, "ot2-step-run-active")
        bridge.STEP_RUN_POLL_PAUSE_S = 0.01
        bridge.BIMS_BASE_URL = "http://bims.test"
        bridge.HEARTBEAT_INTERVAL = 0.02
        bridge.HELD_SAMPLE_GAP_S = 0.0
        bridge.HELD_BACKOFF_MIN_S = 10.0
        bridge.BRIDGE_DEVICE_ID = "ot2-b07-bridge"
        self.held_path = os.path.join(self.tmp, "held-samples.jsonl")
        self.rej_path = os.path.join(self.tmp, "held-samples.rejected.jsonl")
        bridge._HELD = bridge.HeldSampleOutbox(self.held_path, self.rej_path)
        self.beat_n = [0]

        def link():
            self.beat_n[0] += 1
            return {"n": self.beat_n[0]}
        bridge.robot_health = lambda: {"name": "ot2"}
        bridge.engine_health = lambda: {"engineOk": True}
        bridge.collect_link_telemetry = link
        for st in (bridge._POLL_PAUSE, bridge._HB_PAUSE):
            st.update({"paused": False, "runId": None})
        self.posts = []  # (url, body)
        self.answer = lambda url, body: FakeResp(200, {"command": None} if url.endswith("/ot2/poll")
                                                 else {"inserted": len(body.get("samples", [])), "rejected": []}
                                                 if url.endswith("/robot-link/samples") else {"success": True})

        def post(url, headers=None, data=None, timeout=None, **kw):
            body = json.loads(data) if data else {}
            self.posts.append((url, body))
            return self.answer(url, body)
        bridge.requests.post = post

    def tearDown(self):
        import shutil
        for k, v in self.saved.items():
            setattr(bridge, k, v)
        bridge.requests.post = self.real_post
        for st in (bridge._POLL_PAUSE, bridge._HB_PAUSE):
            st.update({"paused": False, "runId": None})
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _activate(self, run_id="run-1"):
        now = time.time()
        with open(bridge.STEP_RUN_MARKER, "w") as f:
            json.dump({"runId": run_id, "pid": 1, "at": now, "until": now + 15}, f)

    def _urls(self, suffix):
        return [b for u, b in self.posts if u.endswith(suffix)]

    def _run(self, target, args, seconds, during=None):
        stop = threading.Event()
        th = threading.Thread(target=target, args=args + (stop,), daemon=True)
        th.start()
        time.sleep(seconds)
        if during:
            during()
            time.sleep(seconds)
        stop.set()
        th.join(3)
        self.assertFalse(th.is_alive())


class CommandPollPauseTests(QuietBase):
    def test_no_marker_polls_as_before(self):
        self._run(bridge.command_poll_loop, (bridge.WorkQueue(),), 0.2)
        self.assertGreater(len(self._urls("/api/agent/ot2/poll")), 2)

    def test_active_marker_starts_no_poll_then_resumes(self):
        self._activate()
        seen = []
        self._run(bridge.command_poll_loop, (bridge.WorkQueue(),), 0.2, during=lambda: (
            seen.append(len(self._urls("/api/agent/ot2/poll"))), os.remove(bridge.STEP_RUN_MARKER)))
        self.assertEqual(seen, [0])
        self.assertGreater(len(self._urls("/api/agent/ot2/poll")), 2)

    def test_in_flight_poll_is_not_cut(self):
        work = bridge.WorkQueue()
        gate = threading.Event()

        def answer(url, body):
            if url.endswith("/ot2/poll"):
                gate.wait(2)  # the long-poll is held server-side
                return FakeResp(200, {"command": {"_id": "c1", "kind": "http"}})
            return FakeResp(200, {})
        self.answer = answer
        # The step run starts while the poll is held; the poll still returns its command.
        self._run(bridge.command_poll_loop, (work,), 0.1, during=lambda: (self._activate(), gate.set()))
        self.assertEqual(len(self._urls("/api/agent/ot2/poll")), 1)
        self.assertEqual(work.describe()["waiting"], [{"source": "queue", "id": "c1", "kind": "http"}])


class HeartbeatHoldTests(QuietBase):
    def test_protocol_mode_unchanged_without_marker(self):
        self._run(bridge.heartbeat_loop, (FakePort(),), 0.15)
        beats = self._urls("/api/agent/scanner/event")
        self.assertGreater(len(beats), 2)
        self.assertEqual(beats[0]["eventType"], "heartbeat")
        self.assertEqual(self._urls("/robot-link/samples"), [])
        self.assertFalse(os.path.exists(self.held_path))

    def test_samples_held_then_replayed_in_order(self):
        self._activate("run-7")
        held = []

        def end_run():
            self.assertEqual(self._urls("/api/agent/scanner/event"), [])
            with open(self.held_path) as f:  # durable on disk while the run is on
                held.extend(json.loads(l) for l in f if l.strip())
            os.remove(bridge.STEP_RUN_MARKER)
        self._run(bridge.heartbeat_loop, (FakePort(),), 0.15, during=end_run)
        self.assertGreater(len(held), 2)
        self.assertEqual([r["metadata"]["link"]["n"] for r in held], list(range(1, len(held) + 1)))
        self.assertEqual(held[0]["source"], "daemon")
        self.assertEqual(held[0]["deviceId"], "ot2-b07-bridge")
        self.assertTrue(held[0]["at"].endswith("Z"))
        self.assertEqual(held[0]["metadata"]["engine"], {"engineOk": True})
        self.assertIs(held[0]["metadata"]["health"], True)
        sent = [row for b in self._urls("/robot-link/samples") for row in b["samples"]]
        self.assertEqual(sent[:len(held)], held)
        self.assertEqual(bridge._HELD.depth(), 0)
        with open(self.held_path) as f:
            self.assertEqual(f.read().strip(), "")
        self.assertGreater(len(self._urls("/api/agent/scanner/event")), 0)  # live heartbeat back

    def test_hold_cadence_follows_the_gap(self):
        bridge.HELD_SAMPLE_GAP_S = 3600.0
        self._activate()
        self._run(bridge.heartbeat_loop, (FakePort(),), 0.15)
        self.assertEqual(bridge._HELD.depth(), 1)
        self.assertEqual(self.posts, [])

    def _hold(self, n):
        for i in range(n):
            bridge._HELD.hold(bridge.held_sample_row({"link": {"n": i}, "engine": {}, "health": None}, time.time()))

    def test_failure_keeps_rows_and_backs_off(self):
        self._hold(3)
        self.answer = lambda url, body: FakeResp(503, {})
        self.assertEqual(bridge._HELD.flush(), 0)
        self.assertEqual(bridge._HELD.depth(), 3)
        self.assertEqual(bridge._HELD.flush(), 0)  # inside the backoff: no second POST
        self.assertEqual(len(self._urls("/robot-link/samples")), 1)
        bridge._HELD._next_try = 0.0
        self.answer = lambda url, body: (_ for _ in ()).throw(OSError("down"))
        self.assertEqual(bridge._HELD.flush(), 0)
        self.assertEqual(bridge._HELD.depth(), 3)
        self.assertEqual(bridge._HELD._failures, 2)
        bridge._HELD._next_try = 0.0
        self.answer = lambda url, body: FakeResp(200, {"inserted": 3, "rejected": []})
        self.assertEqual(bridge._HELD.flush(), 3)
        last = self._urls("/robot-link/samples")[-1]["samples"]
        self.assertEqual([r["metadata"]["link"]["n"] for r in last], [0, 1, 2])

    def test_old_bims_keeps_rows(self):
        self._hold(2)
        self.answer = lambda url, body: FakeResp(200, {"inserted": 0, "rejected": [
            {"index": 0, "reason": "paths must be a non-empty array"}, {"index": 1, "reason": "paths must be a non-empty array"}]})
        self.assertEqual(bridge._HELD.flush(), 0)
        self.assertEqual(bridge._HELD.depth(), 2)

    def test_refused_rows_move_to_the_rejected_file(self):
        self._hold(3)
        self.answer = lambda url, body: FakeResp(200, {"inserted": 2, "rejected": [{"index": 1, "reason": "at must be within 1 day of now"}]})
        self.assertEqual(bridge._HELD.flush(), 2)
        self.assertEqual(bridge._HELD.depth(), 0)
        with open(self.rej_path) as f:
            rej = [json.loads(l) for l in f if l.strip()]
        self.assertEqual(len(rej), 1)
        self.assertEqual(rej[0]["row"]["metadata"]["link"]["n"], 1)

    def test_batches_in_order(self):
        saved = bridge.HELD_SEND_BATCH
        bridge.HELD_SEND_BATCH = 2
        try:
            self._hold(5)
            self.assertEqual(bridge._HELD.flush(), 5)
        finally:
            bridge.HELD_SEND_BATCH = saved
        batches = [[r["metadata"]["link"]["n"] for r in b["samples"]] for b in self._urls("/robot-link/samples")]
        self.assertEqual(batches, [[0, 1], [2, 3], [4]])

    def test_restart_keeps_held_rows(self):
        self._hold(2)
        again = bridge.HeldSampleOutbox(self.held_path, self.rej_path)
        self.assertEqual(again.depth(), 2)


if __name__ == "__main__":
    unittest.main()
