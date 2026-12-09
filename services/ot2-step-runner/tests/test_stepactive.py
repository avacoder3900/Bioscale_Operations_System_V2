"""stepactive.py: the "step run active" marker file and the arm Pi signal."""
import json
import os
import shutil
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import fakes  # noqa: E402
import stepactive  # noqa: E402
from http_util import HttpResponse, LinkError  # noqa: E402


class RecordingArm(object):
    def __init__(self, fail=None):
        self.calls = []
        self.fail = fail

    def step_run(self, run_id, active, ttl_s):
        self.calls.append((run_id, active, ttl_s))
        if self.fail:
            raise self.fail


class TestMarkerFreshness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, 'ot2-step-run-active')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _age(self, seconds):
        t = time.time() - seconds
        os.utime(self.path, (t, t))

    def test_missing_marker_is_inactive(self):
        self.assertFalse(stepactive.is_active(self.path))

    def test_fresh_marker_is_active(self):
        self.assertTrue(stepactive.write_marker(self.path, 'run-1'))
        self.assertTrue(stepactive.is_active(self.path))
        self._age(14)
        self.assertTrue(stepactive.is_active(self.path))

    def test_stale_marker_is_inactive(self):
        # A runner that died without deleting it silences nothing after 15 s.
        stepactive.write_marker(self.path, 'run-1')
        self._age(16)
        self.assertFalse(stepactive.is_active(self.path))

    def test_marker_far_in_the_future_is_inactive(self):
        stepactive.write_marker(self.path, 'run-1')
        self._age(-3600)  # the clock stepped back an hour
        self.assertFalse(stepactive.is_active(self.path))

    def test_unwritable_marker_is_quiet(self):
        self.assertFalse(stepactive.write_marker(os.path.join(self.tmp, 'no', 'such', 'dir', 'm'), 'run-1'))
        stepactive.remove_marker(os.path.join(self.tmp, 'absent'))  # no raise


class TestKeeper(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, 'ot2-step-run-active')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _wait_calls(self, arm, n, limit=3.0):
        t0 = time.time()
        while len(arm.calls) < n and time.time() - t0 < limit:
            time.sleep(0.01)

    def test_marker_lives_exactly_as_long_as_the_run(self):
        arm = RecordingArm()
        with stepactive.Keeper('run-7', arm, path=self.path, refresh_s=10.0) as k:
            self.assertTrue(stepactive.is_active(self.path))
            self._wait_calls(arm, 1)
            self.assertEqual(arm.calls[0], ('run-7', True, k.ttl_s))
        self.assertFalse(os.path.exists(self.path))
        self.assertFalse(stepactive.is_active(self.path))
        self.assertEqual(arm.calls[-1], ('run-7', False, 15.0))

    def test_refresh_keeps_the_marker_fresh(self):
        arm = RecordingArm()
        k = stepactive.Keeper('run-8', arm, path=self.path, refresh_s=0.05)
        k.start()
        try:
            old = time.time() - 60
            os.utime(self.path, (old, old))
            self.assertFalse(stepactive.is_active(self.path))
            t0 = time.time()
            while not stepactive.is_active(self.path) and time.time() - t0 < 3.0:
                time.sleep(0.01)
            self.assertTrue(stepactive.is_active(self.path))
            self._wait_calls(arm, 2)
            self.assertGreaterEqual(len([c for c in arm.calls if c[1]]), 2)
        finally:
            k.stop()
        self.assertFalse(os.path.exists(self.path))

    def test_marker_removed_when_the_run_raises(self):
        with self.assertRaises(RuntimeError):
            with stepactive.Keeper('run-9', RecordingArm(), path=self.path, refresh_s=10.0):
                raise RuntimeError('boom')
        self.assertFalse(os.path.exists(self.path))

    def test_a_silent_arm_pi_never_breaks_the_keeper(self):
        arm = RecordingArm(fail=LinkError('connection refused'))
        with stepactive.Keeper('run-10', arm, path=self.path, refresh_s=10.0):
            self.assertTrue(stepactive.is_active(self.path))
            self._wait_calls(arm, 1)
        self.assertFalse(os.path.exists(self.path))
        self.assertEqual([c[1] for c in arm.calls], [True, False])

    def test_no_arm_only_the_marker(self):
        with stepactive.Keeper('run-11', None, path=self.path, refresh_s=10.0):
            self.assertTrue(stepactive.is_active(self.path))
        self.assertFalse(stepactive.is_active(self.path))


class TestArmClientStepRun(unittest.TestCase):
    def test_posts_the_flag(self):
        from arm import ArmClient
        seen = []

        def http(method, url, body=None, headers=None, timeout=5.0):
            seen.append((method, url, body, timeout))
            return HttpResponse(200, {}, {'active': True})
        ArmClient('http://arm', 'k', http=http).step_run('run-1', True, 15.0)
        self.assertEqual(seen, [('POST', 'http://arm/ot2/step-run', {'run_id': 'run-1', 'active': True, 'ttl_s': 15.0}, 2.0)])

    def test_an_older_pi_404_raises_for_the_keeper_to_ignore(self):
        from arm import ArmClient, ArmError
        arm = ArmClient('http://arm', 'k', http=lambda *a, **k: HttpResponse(404, {}, {'detail': 'Not Found'}))
        with self.assertRaises(ArmError):
            arm.step_run('run-1', True, 15.0)


class TestRunnerWrapsTheRun(unittest.TestCase):
    """runner.run_assignment holds the marker for exactly the run."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, 'ot2-step-run-active')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _runner(self):
        import runner
        robot, self.arm_fake, bims = fakes.FakeRobot(), fakes.FakeArm(), fakes.FakeBims()
        router = fakes.Router(**{fakes.ROBOT_URL: robot, fakes.ARM_URL: self.arm_fake, fakes.BIMS_URL: bims})
        cfg = {'BIMS_BASE_URL': fakes.BIMS_URL, 'BIMS_AGENT_API_KEY': 'agent-key', 'ROBOT_ARM_API_KEY': 'arm-key',
               'RUNNER_DEVICE_ID': 'ot2-b07-steprunner', 'OT2_BASE_URL': fakes.ROBOT_URL, 'ARM_PI_URL': fakes.ARM_URL,
               'JOURNAL_DIR': self.tmp, 'BRIDGE_ENV': '/nonexistent', 'DATA_DIR': self.tmp,
               'STEP_ACTIVE_FILE': self.path}
        return runner.Runner(cfg, http=router)

    def _fake_executor(self, r, during, raises=None, state='completed'):
        from arm import ArmClient
        path = self.path

        class Ex(object):
            run_id = 'run-42'
            arm = ArmClient(fakes.ARM_URL, 'arm-key', http=r.http)

            def run(self):
                during.append(stepactive.is_active(path))
                if raises:
                    raise raises
                return state

        class J(object):
            pass
        r.make_executor = lambda assignment: (Ex(), J())
        r.uploader.flush = lambda j, t: None

    def test_active_during_the_run_only(self):
        r = self._runner()
        during = []
        self._fake_executor(r, during)
        self.assertEqual(r.run_assignment({'runId': 'run-42'}), 'completed')
        self.assertEqual(during, [True])
        self.assertFalse(os.path.exists(self.path))
        posts = [c for c in self.arm_fake.calls if c[1] == '/ot2/step-run']
        self.assertEqual(posts[-1][2], {'run_id': 'run-42', 'active': False, 'ttl_s': 15.0})

    def test_cleared_when_the_run_raises(self):
        r = self._runner()
        during = []
        self._fake_executor(r, during, raises=RuntimeError('boom'))
        with self.assertRaises(RuntimeError):
            r.run_assignment({'runId': 'run-42'})
        self.assertEqual(during, [True])
        self.assertFalse(os.path.exists(self.path))

    def test_cleared_on_every_terminal_state(self):
        # 0.4.2: the bridge pauses its trigger poll on this marker, so every end must clear it.
        for state in ('completed', 'stopped', 'failed', 'aborted'):
            r = self._runner()
            during = []
            self._fake_executor(r, during, state=state)
            self.assertEqual(r.run_assignment({'runId': 'run-42'}), state)
            self.assertEqual(during, [True], state)
            self.assertFalse(os.path.exists(self.path), state)


class TestMarkerContents(unittest.TestCase):
    """0.4.2: {runId, pid, at, until} written atomically and refreshed while the run lasts."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, 'ot2-step-run-active')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _read(self):
        with open(self.path) as f:
            return json.load(f)

    def test_written_on_start_with_until(self):
        with stepactive.Keeper('run-12', None, path=self.path, refresh_s=10.0, ttl_s=15.0):
            body = self._read()
            self.assertEqual(body['runId'], 'run-12')
            self.assertEqual(body['pid'], os.getpid())
            self.assertAlmostEqual(body['until'] - body['at'], 15.0, places=3)
            self.assertGreater(body['until'], time.time())
            self.assertFalse(os.path.exists(self.path + '.tmp'))
        self.assertFalse(os.path.exists(self.path))

    def test_refreshed_while_active(self):
        with stepactive.Keeper('run-13', None, path=self.path, refresh_s=0.05):
            first = self._read()['until']
            t0 = time.time()
            later = first
            while later <= first and time.time() - t0 < 3.0:
                time.sleep(0.02)
                try:
                    later = self._read()['until']
                except (ValueError, OSError):
                    pass
            self.assertGreater(later, first)
        self.assertFalse(os.path.exists(self.path))


if __name__ == '__main__':
    unittest.main()
