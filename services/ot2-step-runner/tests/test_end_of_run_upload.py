"""0.5.0 end-of-run logs: a run's journal is written all run long and uploaded only
once the run has ended, before the runner reports idle; BIMS down at the end is
retried until it takes it; journals from earlier runs upload only while no run is
on; what BIMS shows live (state, answered controls, steps) rides the heartbeat;
the pre-run storage check refuses, allows, or skips the arm Pi when its route is missing."""
import os
import shutil
import sys
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import fakes  # noqa: E402
import journal as journal_mod  # noqa: E402
import programs  # noqa: E402
import runner as runner_mod  # noqa: E402
from harness import Harness  # noqa: E402
from http_util import LinkError  # noqa: E402

GB = 1024 * 1024 * 1024
MB = 1024 * 1024


def wait_until(pred, timeout=10.0, what='condition'):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return
        time.sleep(0.01)
    raise AssertionError('timed out waiting for %s' % what)


class WatchedBims(object):
    """FakeBims, plus: every /events POST noted with whether a run was on at the time;
    /events (and the heartbeat) can be switched to "no answer"; a heartbeat answer extra."""

    def __init__(self, fake, runner_ref):
        self.fake = fake
        self.runner_ref = runner_ref
        self.posts = []             # (runId, run_on)
        self.events_down = False
        self.heartbeat_extra = {}

    @property
    def down(self):
        return self.fake.down

    def handle(self, method, path, query, body, headers):
        if path.endswith('/events'):
            r = self.runner_ref[0]
            self.posts.append((body['runId'], r is not None and r.executor is not None))
            if self.events_down:
                raise LinkError('POST /events: network unreachable')
        if path.endswith('/heartbeat'):
            if self.events_down:
                raise LinkError('POST /heartbeat: network unreachable')
            res = self.fake.handle(method, path, query, body, headers)
            res.json.update(self.heartbeat_extra)
            return res
        return self.fake.handle(method, path, query, body, headers)


class StorageArm(object):
    """FakeArm with GET /system/storage: status 404 (Pi not updated) or a free_bytes answer."""

    def __init__(self, fake, free=10 * GB, status=200):
        self.fake = fake
        self.free = free
        self.status = status

    @property
    def down(self):
        return self.fake.down

    def handle(self, method, path, query, body, headers):
        if path == '/system/storage':
            assert headers.get('x-api-key') == 'arm-key'
            if self.status != 200:
                return fakes._resp(self.status, {'detail': 'Not Found'})
            return fakes._resp(200, {'free_bytes': self.free, 'held_bytes': 0})
        return self.fake.handle(method, path, query, body, headers)


class _RunnerCase(unittest.TestCase):
    def setUp(self):
        self._backoff = journal_mod.BACKOFF_S
        journal_mod.BACKOFF_S = (0.05, 0.1)
        self._end = runner_mod.END_UPLOAD_S
        self.harnesses = []
        self.tmp = None

    def tearDown(self):
        journal_mod.BACKOFF_S = self._backoff
        runner_mod.END_UPLOAD_S = self._end
        for h in self.harnesses:
            h.cleanup()

    def harness(self, **kw):
        h = Harness(programs.build(carts=1), barcodes=['C1'], **kw)
        self.harnesses.append(h)
        ref = [None]
        self.bims = WatchedBims(h.bims_fake, ref)
        h.router.add(fakes.BIMS_URL, self.bims)
        cfg = {'BIMS_BASE_URL': fakes.BIMS_URL, 'BIMS_AGENT_API_KEY': 'agent-key', 'ROBOT_ARM_API_KEY': 'arm-key',
               'RUNNER_DEVICE_ID': 'ot2-b07-steprunner', 'OT2_BASE_URL': fakes.ROBOT_URL, 'ARM_PI_URL': fakes.ARM_URL,
               'JOURNAL_DIR': os.path.join(h.tmp, 'journal'), 'BRIDGE_ENV': '/nonexistent', 'DATA_DIR': h.tmp,
               'STEP_ACTIVE_FILE': os.path.join(h.tmp, 'step-active')}
        r = runner_mod.Runner(cfg, http=h.router)
        ref[0] = r
        r.make_executor = lambda assignment: (h.executor, h.journal)
        r.uploader.start()
        self.addCleanup(r.uploader.stop)
        return h, r

    def run_events(self, h, run_id='run-1'):
        return [p for p in self.bims.posts if p[0] == run_id]


class TestUploadAtTheEnd(_RunnerCase):
    def _assert_end_upload(self, h, r, expect_state, expect_reason=None):
        posts = self.run_events(h)
        self.assertTrue(posts, 'the journal was never uploaded')
        self.assertEqual([p for p in posts if p[1]], [], 'events were uploaded while the run was on')
        self.assertEqual(len(h.bims_fake.all_events('run-1')), len(h.journal.events))
        self.assertFalse(h.journal.has_pending())
        last = h.bims_fake.all_events('run-1')[-1]
        self.assertEqual((last['kind'], last['detail']['state']), ('run_state', expect_state))
        if expect_reason:
            self.assertEqual(last['detail'].get('reason'), expect_reason)
        body = r.heartbeat_body()
        self.assertEqual((body['state'], body['runId'], body['pendingRunIds']), ('idle', None, []))
        self.assertNotIn('run', body)

    def test_completed(self):
        h, r = self.harness()
        self.assertEqual(r.run_assignment(h.assignment), 'completed')
        self._assert_end_upload(h, r, 'completed')

    def test_stopped(self):
        h, r = self.harness()
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        self.assertEqual(r.run_assignment(h.assignment), 'stopped')
        self._assert_end_upload(h, r, 'stopped')

    def test_failed(self):
        h, r = self.harness()
        h.arm_fake.down = True
        self.assertEqual(r.run_assignment(h.assignment), 'failed')
        self._assert_end_upload(h, r, 'failed', 'Arm Not Answering')

    def test_aborted_by_recover(self):
        h, r = self.harness()
        h.executor.handle_control({'seq': 1, 'action': 'abort'})
        self.assertEqual(r.run_assignment(h.assignment), 'failed')
        self._assert_end_upload(h, r, 'failed', 'Recover')

    def test_nothing_uploads_mid_run_even_with_the_uploader_poked(self):
        h, r = self.harness()
        seen = []

        def poke_during(*a):
            # Mid-run: the uploader is paused; poking it sends nothing.
            r.uploader.poke()
            time.sleep(0.05)
            seen.append(len(self.bims.posts))
        h.robot_fake.on_move = lambda *a: (h.serial.moved(*a), poke_during())
        self.assertEqual(r.run_assignment(h.assignment), 'completed')
        self.assertTrue(seen)
        self.assertEqual(set(seen), {0})
        self.assertGreater(len(self.bims.posts), 0)


class TestBimsDownAtTheEnd(_RunnerCase):
    def test_retried_until_bims_takes_it_before_idle(self):
        h, r = self.harness()
        out = {}
        self.bims.events_down = True
        t = threading.Thread(target=lambda: out.setdefault('state', r.run_assignment(h.assignment)), daemon=True)
        t.start()
        wait_until(lambda: r.finishing == 'run-1', what='the end upload')
        wait_until(lambda: len(self.run_events(h)) >= 3, what='retries')
        self.assertTrue(t.is_alive())
        self.assertTrue(h.journal.has_pending())
        body = r.heartbeat_body()
        self.assertEqual((body['state'], body['runId']), ('uploading', 'run-1'))
        self.assertEqual(body['pendingRunIds'], ['run-1'])
        self.assertTrue(os.path.exists(h.journal.path))   # durable on disk meanwhile
        self.bims.events_down = False
        t.join(10.0)
        self.assertFalse(t.is_alive())
        self.assertEqual(out['state'], 'completed')
        self.assertEqual(len(h.bims_fake.all_events('run-1')), len(h.journal.events))
        self.assertEqual(r.heartbeat_body()['state'], 'idle')

    def test_long_outage_goes_idle_and_keeps_retrying(self):
        runner_mod.END_UPLOAD_S = 0.3
        h, r = self.harness()
        self.bims.events_down = True
        self.assertEqual(r.run_assignment(h.assignment), 'completed')
        body = r.heartbeat_body()
        self.assertEqual((body['state'], body['runId'], body['pendingRunIds']), ('idle', None, ['run-1']))
        self.bims.events_down = False
        wait_until(lambda: not h.journal.has_pending(), what='the late upload')
        self.assertEqual(len(h.bims_fake.all_events('run-1')), len(h.journal.events))
        self.assertEqual(h.bims_fake.all_events('run-1')[-1]['detail']['state'], 'completed')


class TestOldJournals(_RunnerCase):
    def _old(self, r, h):
        old = journal_mod.Journal(os.path.join(h.tmp, 'journal'), 'run-old')
        old.append('runner', None, 'run_state', True, {'state': 'preflight', 'runId': 'run-old'})
        old.append('runner', None, 'run_state', False, {'state': 'failed', 'reason': 'Runner Restarted'})
        return old

    def test_old_journal_uploads_when_idle(self):
        h, r = self.harness()
        old = self._old(r, h)
        r.uploader.add(old)
        r.uploader.poke()
        wait_until(lambda: not old.has_pending(), what='the old journal')
        self.assertEqual(len(h.bims_fake.all_events('run-old')), 2)

    def test_old_journal_waits_while_a_run_is_on(self):
        h, r = self.harness()
        old = self._old(r, h)
        journal_mod.BACKOFF_S = (0.3,)
        self.bims.events_down = True   # it cannot go before the run starts
        r.uploader.add(old)
        r.uploader.poke()
        wait_until(lambda: self.run_events(h, 'run-old'), what='a first try')
        self.bims.events_down = False
        # The run starts before its next try: nothing of it goes while the run is on.
        self.assertEqual(r.run_assignment(h.assignment), 'completed')
        self.assertEqual([p for p in self.bims.posts if p[1]], [])
        wait_until(lambda: not old.has_pending(), what='the old journal after the run')
        self.assertEqual(len(h.bims_fake.all_events('run-old')), 2)


class TestHeartbeatCarriesTheRun(_RunnerCase):
    def test_summary_and_control_answer(self):
        h, r = self.harness()
        r.executor = h.executor
        h.executor.emit('runner', None, 'run_state', True, {'state': 'running', 'runId': 'run-1', 'controlSeq': 0})
        h.executor.emit('ot2', 'ot2.c1.move', 'step_start', True, {'type': 'moveToWell', 'label': 'Move To Scan'})
        body = r.heartbeat_body()
        run = body['run']
        self.assertEqual((run['runId'], run['state'], run['controlSeq']), ('run-1', 'running', 0))
        self.assertEqual(run['seq'], h.journal.events[0]['seq'])
        self.assertEqual(run['current']['ot2']['stepId'], 'ot2.c1.move')
        self.assertEqual(run['current']['ot2']['label'], 'Move To Scan')
        self.assertIsNone(run['current']['arm'])
        # The newest operator control rides the heartbeat answer and is answered on the next one.
        self.bims.heartbeat_extra = {'control': {'runId': 'run-1', 'seq': 1, 'action': 'pause'}}
        self.assertTrue(r.heartbeat_once())
        self.assertEqual(h.executor.control.state, 'paused')
        run = r.heartbeat_body()['run']
        self.assertEqual((run['state'], run['controlSeq']), ('paused', 1))
        self.assertEqual(h.bims_fake.heartbeats[-1]['run']['runId'], 'run-1')
        # A control for another run is never applied.
        self.bims.heartbeat_extra = {'control': {'runId': 'run-9', 'seq': 2, 'action': 'stop'}}
        r.heartbeat_once()
        self.assertFalse(h.executor.control.stop_requested)
        r.executor = None

    def test_only_control_answers_holds_and_ends_wake_the_heartbeat(self):
        h, r = self.harness()
        r.executor = h.executor
        h.executor.on_summary = r.wake_heartbeat
        ex = h.executor

        def woke(track, step_id, kind, detail):
            r._hb_wake.clear()
            ex.emit(track, step_id, kind, True, detail)
            return r._hb_wake.is_set()

        rs = lambda state, seq=0: {'state': state, 'runId': 'run-1', 'controlSeq': seq}
        # The run starting and every step change ride the regular 10 s heartbeat.
        self.assertFalse(woke('runner', None, 'run_state', rs('preflight')))
        self.assertFalse(woke('runner', None, 'run_state', rs('running')))
        self.assertFalse(woke('ot2', 'ot2.c1.move', 'step_start', {'label': 'Move To Scan'}))
        self.assertFalse(woke('arm', 'arm.grab', 'step_start', {'label': 'Grab'}))
        self.assertEqual(ex.run_summary()['current']['arm']['stepId'], 'arm.grab')   # still in the next one
        # Pause (or a hold), Resume, a control answered with no change, Stop, the end: at once.
        self.assertTrue(woke('runner', None, 'run_state', rs('paused', 1)))
        self.assertTrue(woke('runner', None, 'run_state', rs('running', 2)))
        self.assertTrue(woke('runner', None, 'run_state', rs('running', 3)))
        self.assertFalse(woke('runner', None, 'run_state', rs('running', 3)))
        self.assertTrue(woke('runner', None, 'run_state', rs('paused', 3)))   # a hold: No Tip Detected
        self.assertTrue(woke('runner', None, 'run_state', rs('stopping', 4)))
        self.assertTrue(woke('runner', None, 'run_state', rs('stopped', 4)))
        r.executor = None

    def test_bims_outage_is_journalled_from_the_heartbeat(self):
        h, r = self.harness()
        r.executor = h.executor
        r.heartbeat_once()
        self.bims.events_down = True
        self.assertFalse(r.heartbeat_once())
        self.assertFalse(r.heartbeat_once())
        self.bims.events_down = False
        self.assertTrue(r.heartbeat_once())
        links = [(e['detail']['peer'], e['detail']['up']) for e in h.journal.events if e['kind'] == 'link']
        self.assertEqual(links, [('bims', True), ('bims', False), ('bims', True)])
        r.executor = None


class TestStorageCheck(unittest.TestCase):
    h = None

    def tearDown(self):
        if self.h is not None:
            self.h.cleanup()

    def _run(self, disk=10 * GB, arm_free=10 * GB, arm_status=200):
        self.h = h = Harness(programs.build(carts=2), barcodes=['C1', 'C2'], config={'disk_free': lambda p: disk})
        h.router.add(fakes.ARM_URL, StorageArm(h.arm_fake, arm_free, arm_status))
        return h.run()

    def notes(self):
        return [e['detail']['text'] for e in self.h.events('note')]

    def test_formula(self):
        import executor
        self.assertEqual(executor.storage_needed(2), 50 * MB + 2 * 350 * 1024 * 20)
        self.assertEqual(executor.storage_needed(0), executor.storage_needed(1))

    def test_refused_when_the_journal_will_not_fit(self):
        import executor
        need = executor.storage_needed(2)
        self.assertEqual(self._run(disk=need - 1), 'failed')
        self.assertEqual(self.h.states()[-1], ('failed', 'Not Enough Storage For Run Logs'))
        self.assertEqual(self.h.robot_fake.commands, [])        # before any motion
        self.assertFalse([c for c in self.h.arm.log if c[0] == 'POST'])

    def test_allowed_with_room(self):
        self.assertEqual(self._run(), 'completed')
        self.assertTrue([n for n in self.notes() if n.startswith('Storage Checked:')])
        self.assertIn('Arm Pi Storage Checked: 10240 MB Free', self.notes())

    def test_refused_when_the_arm_pi_is_short(self):
        self.assertEqual(self._run(arm_free=100 * MB), 'failed')
        self.assertEqual(self.h.states()[-1], ('failed', 'Not Enough Storage On Arm Pi'))
        self.assertEqual(self.h.robot_fake.commands, [])

    def test_arm_pi_without_the_route_is_skipped(self):
        self.assertEqual(self._run(arm_status=404), 'completed')
        self.assertIn('Arm Pi Storage Check Skipped', self.notes())


if __name__ == '__main__':
    unittest.main()
