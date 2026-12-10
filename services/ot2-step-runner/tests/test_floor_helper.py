"""0.6.0 floor helper (docs/prds/FLOOR-HELPER-CONTRACT.md): the run summary goes to the lab
iMac's helper on every change, as a keepalive and once at the end; the helper's local
controls are applied once each, beside BIMS's, with their own seq; a helper that is down
or hangs changes nothing about the run; every local control is journalled for BIMS."""
import http.server
import os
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
import floor_helper  # noqa: E402
import journal as journal_mod  # noqa: E402
import programs  # noqa: E402
import runner as runner_mod  # noqa: E402
from executor import RUNNER_VERSION  # noqa: E402
from harness import Harness  # noqa: E402
from http_util import LinkError, urllib_http  # noqa: E402

FLOOR_URL = 'http://floor.test:8790'
FLOOR_KEY = 'floor-key'


def wait_until(pred, timeout=10.0, what='condition'):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return
        time.sleep(0.01)
    raise AssertionError('timed out waiting for %s' % what)


class FakeFloorHelper(object):
    """The helper's two runner routes. A control is pending until a state arrives with
    localControlSeq >= its seq; the state answer piggy-backs the newest pending one, and
    the long-poll hands out the next one after `after`: the runner sees each control twice."""

    def __init__(self):
        self.lock = threading.Lock()
        self.states = []
        self.controls = []          # [{seq, action, by, at}]
        self.down = False
        self.control_calls = 0
        self.piggyback = True

    def add(self, action, username='alejandro'):
        with self.lock:
            seq = len(self.controls) + 1
            self.controls.append({'seq': seq, 'action': action, 'by': {'username': username}, 'at': 1765300000000 + seq})
            return seq

    def handle(self, method, path, query, body, headers):
        assert headers.get('x-floor-key') == FLOOR_KEY, 'runner routes need the floor key'
        assert 'x-agent-api-key' not in headers and 'x-api-key' not in headers, 'never a cloud key'
        if path == '/runner/state':
            assert method == 'POST'
            with self.lock:
                self.states.append(body)
                acked = int(body.get('localControlSeq') or 0)
                pending = [c for c in self.controls if c['seq'] > acked]
            ctl = pending[-1] if (pending and self.piggyback) else None
            return fakes._resp(200, {'ok': True, 'control': ctl})
        if path == '/runner/control':
            assert method == 'GET'
            after = int(query.get('after', 0))
            with self.lock:
                self.control_calls += 1
                nxt = [c for c in self.controls if c['seq'] > after]
            if nxt:
                return fakes._resp(200, nxt[0])
            time.sleep(0.02)
            return fakes._resp(204, None)
        return fakes._resp(404, {'error': 'Not Found'})


def local_notes(h):
    return [e['detail']['control'] for e in h.events('note') if isinstance(e['detail'].get('control'), dict)]


def floor_links(h):
    return [e['detail']['up'] for e in h.events('link') if e['detail'].get('peer') == 'floor']


class _FloorCase(unittest.TestCase):
    def setUp(self):
        self._backoff = journal_mod.BACKOFF_S
        journal_mod.BACKOFF_S = (0.05, 0.1)
        self._keepalive = floor_helper.KEEPALIVE_S
        self._ctl_backoff = floor_helper.CONTROL_BACKOFF_S
        floor_helper.CONTROL_BACKOFF_S = (0.05,)
        self.harnesses = []

    def tearDown(self):
        journal_mod.BACKOFF_S = self._backoff
        floor_helper.KEEPALIVE_S = self._keepalive
        floor_helper.CONTROL_BACKOFF_S = self._ctl_backoff
        for h in self.harnesses:
            h.cleanup()

    def harness(self, floor=True, program=None, barcodes=('C1',), config=None, **kw):
        h = Harness(program or programs.build(carts=1), barcodes=list(barcodes), config=config, **kw)
        self.harnesses.append(h)
        self.floor = FakeFloorHelper()
        h.router.add(FLOOR_URL, self.floor)
        cfg = {'BIMS_BASE_URL': fakes.BIMS_URL, 'BIMS_AGENT_API_KEY': 'agent-key', 'ROBOT_ARM_API_KEY': 'arm-key',
               'RUNNER_DEVICE_ID': 'ot2-b07-steprunner', 'OT2_BASE_URL': fakes.ROBOT_URL, 'ARM_PI_URL': fakes.ARM_URL,
               'JOURNAL_DIR': os.path.join(h.tmp, 'journal'), 'BRIDGE_ENV': '/nonexistent', 'DATA_DIR': h.tmp,
               'STEP_ACTIVE_FILE': os.path.join(h.tmp, 'step-active')}
        if floor:
            cfg.update({'FLOOR_HELPER_URL': FLOOR_URL, 'FLOOR_HELPER_KEY': FLOOR_KEY})
        r = runner_mod.Runner(cfg, http=h.router)
        r.make_executor = lambda assignment: (h.executor, h.journal)
        r.uploader.start()
        self.addCleanup(r.uploader.stop)
        return h, r

    def run_in_thread(self, r, h):
        out = {}
        t = threading.Thread(target=lambda: out.setdefault('state', r.run_assignment(h.assignment)), daemon=True)
        t.start()

        def wait(timeout=30.0):
            t.join(timeout)
            if t.is_alive():
                raise AssertionError('run did not end (state %s)' % h.executor.state)
            return out['state']
        return wait


class TestConfig(unittest.TestCase):
    def test_off_unless_both_are_set(self):
        self.assertIsNone(floor_helper.client_from_config({}))
        self.assertIsNone(floor_helper.client_from_config({'FLOOR_HELPER_URL': FLOOR_URL}))
        self.assertIsNone(floor_helper.client_from_config({'FLOOR_HELPER_KEY': FLOOR_KEY}))
        c = floor_helper.client_from_config({'FLOOR_HELPER_URL': FLOOR_URL + '/', 'FLOOR_HELPER_KEY': FLOOR_KEY})
        self.assertEqual((c.base, c.key), (FLOOR_URL, FLOOR_KEY))

    def test_load_config_reads_them_from_the_environment(self):
        cfg = runner_mod.load_config(env_path='/nonexistent/.env',
                                     environ={'FLOOR_HELPER_URL': FLOOR_URL, 'FLOOR_HELPER_KEY': FLOOR_KEY, 'OTHER': 'x'})
        self.assertEqual((cfg['FLOOR_HELPER_URL'], cfg['FLOOR_HELPER_KEY']), (FLOOR_URL, FLOOR_KEY))
        self.assertNotIn('OTHER', cfg)

    def test_version(self):
        self.assertEqual(RUNNER_VERSION, 'ot2-step-runner/0.6.6')


class TestStatePosts(_FloorCase):
    def test_on_every_change_and_a_final_one(self):
        floor_helper.KEEPALIVE_S = 30.0   # only changes post here
        h, r = self.harness()
        self.assertEqual(r.run_assignment(h.assignment), 'completed')
        states = self.floor.states
        self.assertGreater(len(states), 5)
        last = states[-1]
        self.assertEqual((last['state'], last['runId'], last['deviceId'], last['version']),
                         ('completed', 'run-1', 'ot2-b07-steprunner', RUNNER_VERSION))
        for s in states:
            for k in ('deviceId', 'runId', 'state', 'reason', 'controlSeq', 'localControlSeq', 'seq', 'current',
                      'carts', 'version', 'at'):
                self.assertIn(k, s)
            self.assertIsInstance(s['at'], int)
        # Step changes post too (LAN): several different OT-2 steps were seen.
        steps = set((s['current']['ot2'] or {}).get('stepId') for s in states)
        self.assertGreater(len(steps - {None}), 3)
        # The cart outcomes so far ride along.
        self.assertEqual(last['carts'][0]['cart'], 1)
        self.assertEqual(last['carts'][0]['outcome'], 'filled')
        self.assertEqual(last['tips']['used'], ['A1'])
        self.assertIsNone(r.floor_link)
        self.assertEqual(floor_links(h), [True])   # up, noted once

    def test_keepalive_while_nothing_changes(self):
        posts = []

        class Client(object):
            def post_state(self, body, timeout=1.0):
                posts.append(body)
                return {'ok': True, 'control': None}

            def control(self, run_id, after, wait_ms=None):
                time.sleep(0.05)
                return None

        link = floor_helper.FloorLink(Client(), 'run-1', summary=lambda: {'state': 'paused'},
                                      on_control=lambda c: None, local_seq=lambda: 0, keepalive_s=0.05).start()
        wait_until(lambda: len(posts) >= 5, what='keepalive posts')
        link.finish()
        n = len(posts)
        time.sleep(0.2)
        self.assertEqual(len(posts), n, 'posts after finish')

    def test_coalesced_latest_wins(self):
        """A burst of changes behind a slow post becomes one post of the newest summary."""
        gate = threading.Event()
        posts = []
        box = {'v': 0}

        class Client(object):
            def post_state(self, body, timeout=1.0):
                posts.append(body['v'])
                if len(posts) == 1:
                    gate.wait(5)
                return {}

            def control(self, run_id, after, wait_ms=None):
                time.sleep(0.05)
                return None

        link = floor_helper.FloorLink(Client(), 'run-1', summary=lambda: {'v': box['v']},
                                      on_control=lambda c: None, local_seq=lambda: 0, keepalive_s=30.0).start()
        wait_until(lambda: posts, what='first post')
        t0 = time.monotonic()
        for i in range(1, 51):
            box['v'] = i
            link.notify()      # never blocks while the post hangs
        self.assertLess(time.monotonic() - t0, 0.5)
        gate.set()
        wait_until(lambda: len(posts) >= 2, what='second post')
        time.sleep(0.1)
        self.assertEqual(posts, [0, 50])
        link.finish()


class TestLocalControls(_FloorCase):
    def test_pause_resume_applied_once(self):
        h, r = self.harness()
        reached, release = h.robot_fake.gate('moveToCoordinates', 18)   # the scan move
        wait = self.run_in_thread(r, h)
        self.assertTrue(reached.wait(10))
        self.floor.add('pause')
        wait_until(lambda: h.executor.local_control_seq == 1, what='local pause')
        release.set()
        wait_until(lambda: h.executor.state == 'paused', what='paused')
        time.sleep(0.15)   # the move in flight when the pause came in finishes
        n = len(h.robot_fake.commands)
        time.sleep(0.3)   # the helper keeps offering seq 1 (piggy-back until acked, long-poll): never again
        self.assertEqual(len(h.robot_fake.commands), n, 'robot moved while paused')
        self.floor.add('resume', username='sam')
        self.assertEqual(wait(), 'completed')
        self.assertEqual([(c['seq'], c['action'], c['by']['username'], c['source']) for c in local_notes(h)],
                         [(1, 'pause', 'alejandro', 'local'), (2, 'resume', 'sam', 'local')])
        st = [s for s, _ in h.states()]
        self.assertEqual(st, ['preflight', 'running', 'paused', 'running', 'completed'])
        # BIMS's controlSeq is untouched; the run_states carry the local seq.
        rs = h.events('run_state')
        self.assertEqual(set(e['detail']['controlSeq'] for e in rs), {0})
        self.assertEqual(rs[2]['detail']['localControlSeq'], 1)
        self.assertEqual(rs[-1]['detail']['localControlSeq'], 2)
        self.assertEqual(self.floor.states[-1]['localControlSeq'], 2)
        notes = [e['detail']['text'] for e in h.events('note')]
        self.assertIn('Local Control: Pause', notes)
        self.assertIn('Local Control: Resume', notes)

    def test_stop(self):
        h, r = self.harness()
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        wait = self.run_in_thread(r, h)
        self.assertTrue(reached.wait(10))
        self.floor.add('stop')
        wait_until(lambda: h.executor.control.stop_requested, what='local stop')
        self.floor.add('stop')   # a second Stop: answered, nothing more
        wait_until(lambda: h.executor.local_control_seq == 2, what='second stop')
        release.set()
        self.assertEqual(wait(), 'stopped')
        self.assertEqual(h.states()[-1], ('stopped', 'Operator Stop'))
        self.assertTrue([c for c in h.commands() if c[2].startswith('safe.')], 'Safe Stop ran')
        self.assertEqual([(c['seq'], c['action']) for c in local_notes(h)], [(1, 'stop'), (2, 'stop')])

    def test_abort(self):
        h, r = self.harness()
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        wait = self.run_in_thread(r, h)
        self.assertTrue(reached.wait(10))
        self.floor.add('abort')
        wait_until(lambda: h.executor.control.aborted, what='local abort')
        release.set()
        self.assertEqual(wait(), 'failed')
        self.assertEqual(h.states()[-1][1], 'Recover')
        self.assertFalse([c for c in h.commands() if c[2].startswith('safe.')], 'no Safe Stop after Recover')
        self.assertEqual([(c['seq'], c['action']) for c in local_notes(h)], [(1, 'abort')])
        self.assertIn('Local Control: Recover', [e['detail']['text'] for e in h.events('note')])

    def test_grab_tip(self):
        h, r = self.harness()
        h.serial.probes = [(None, None), (10, 10)]
        wait = self.run_in_thread(r, h)
        wait_until(lambda: ('paused', 'No Tip Detected') in h.states(), what='no tip pause')
        self.floor.add('retryTip:C4')
        self.assertEqual(wait(), 'completed', h.states())
        self.assertEqual([c[1]['wellName'] for c in h.commands() if c[0] == 'pickUpTip'][:2], ['A1', 'C4'])
        self.assertEqual([(c['seq'], c['action']) for c in local_notes(h)], [(1, 'retryTip:C4')])
        self.assertIn('Local Control: Grab Tip C4', [e['detail']['text'] for e in h.events('note')])


class TestBothSources(_FloorCase):
    def test_seqs_tracked_apart_at_the_executor(self):
        h = Harness(programs.build(carts=1), barcodes=['C1'])
        self.harnesses.append(h)
        ex = h.executor
        ex.control.state = 'running'
        ex.handle_control({'seq': 1, 'action': 'pause'})                                    # BIMS 1
        self.assertEqual(ex.control.state, 'paused')
        ex.handle_control({'seq': 1, 'action': 'resume', 'by': {'username': 'al'}}, source='local')   # local 1
        self.assertEqual(ex.control.state, 'running', 'local seq 1 is not BIMS seq 1')
        ex.handle_control({'seq': 1, 'action': 'pause'})                                    # BIMS 1 again: ignored
        ex.handle_control({'seq': 1, 'action': 'pause', 'by': {'username': 'al'}}, source='local')    # local 1 again: ignored
        self.assertEqual(ex.control.state, 'running')
        ex.handle_control({'seq': 2, 'action': 'pause', 'by': {'username': 'al'}}, source='local')    # local 2
        self.assertEqual(ex.control.state, 'paused')
        ex.handle_control({'seq': 2, 'action': 'pause'})                                    # BIMS 2: already paused, answered
        ex.handle_control({'seq': 3, 'action': 'resume'})                                   # BIMS 3
        self.assertEqual(ex.control.state, 'running')
        self.assertEqual((ex.control_seq, ex.local_control_seq), (3, 2))
        self.assertEqual([(c['seq'], c['action']) for c in local_notes(h)], [(1, 'resume'), (2, 'pause')])
        last = h.events('run_state')[-1]['detail']
        self.assertEqual((last['controlSeq'], last['localControlSeq']), (3, 2))
        # The BIMS heartbeat summary carries both.
        s = ex.run_summary()
        self.assertEqual((s['controlSeq'], s['localControlSeq']), (3, 2))

    def test_interleaved_during_a_run(self):
        h, r = self.harness(config={'control_poll': True, 'control_min_interval_s': 0.02, 'control_wait_ms': 50})
        reached, release = h.robot_fake.gate('moveToCoordinates', 18)
        wait = self.run_in_thread(r, h)
        self.assertTrue(reached.wait(10))
        h.bims_fake.controls.append({'seq': 1, 'action': 'pause'})          # cloud Pause
        wait_until(lambda: h.executor.control_seq == 1, what='BIMS pause')
        release.set()
        wait_until(lambda: h.executor.state == 'paused', what='paused')
        # The heartbeat to BIMS carries both seqs.
        r.executor = h.executor
        self.floor.add('resume')                                            # local Resume, seq 1
        # The summary takes a control's seq from the run_state that answers it, which the
        # helper thread emits just after it bumps local_control_seq: wait for that answer.
        wait_until(lambda: h.executor.run_summary().get('localControlSeq') == 1, what='local resume answered')
        body = r.heartbeat_body()['run']
        self.assertEqual((body['controlSeq'], body['localControlSeq']), (1, 1))
        self.assertEqual(wait(), 'completed')
        self.assertEqual([s for s, _ in h.states()], ['preflight', 'running', 'paused', 'running', 'completed'])
        self.assertEqual([(c['seq'], c['action']) for c in local_notes(h)], [(1, 'resume')])
        self.assertEqual((h.executor.control_seq, h.executor.local_control_seq), (1, 1))


class TestHelperDown(_FloorCase):
    def _baseline(self):
        h, r = self.harness(floor=False)
        self.assertIsNone(r.floor)
        self.assertEqual(r.run_assignment(h.assignment), 'completed')
        self.assertEqual(self.floor.states, [])
        self.assertEqual(floor_links(h), [])
        return h.command_types()

    def test_down_all_run_changes_nothing(self):
        expected = self._baseline()
        h, r = self.harness()
        self.floor.down = True
        self.assertEqual(r.run_assignment(h.assignment), 'completed')
        self.assertEqual(h.command_types(), expected)
        self.assertEqual(floor_links(h), [False])   # noted once, however many tries failed
        self.assertEqual(h.events('link')[0]['error'], 'Floor Helper Not Answering')

    def test_down_then_back(self):
        h, r = self.harness()
        self.floor.down = True
        reached, release = h.robot_fake.gate('moveToCoordinates', 18)
        wait = self.run_in_thread(r, h)
        self.assertTrue(reached.wait(10))
        wait_until(lambda: floor_links(h) == [False], what='down noted')
        self.floor.down = False
        self.floor.add('pause')
        wait_until(lambda: h.executor.local_control_seq == 1, what='control after the helper came back')
        release.set()
        wait_until(lambda: h.executor.state == 'paused', what='paused')
        self.floor.add('resume')
        self.assertEqual(wait(), 'completed')
        self.assertEqual(floor_links(h), [False, True])
        self.assertEqual(self.floor.states[-1]['state'], 'completed')

    def test_a_hanging_helper_times_out_in_a_second(self):
        class Hang(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                time.sleep(3.0)

            def do_GET(self):
                time.sleep(3.0)

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(('127.0.0.1', 0), Hang)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        client = floor_helper.FloorHelperClient('http://127.0.0.1:%d' % srv.server_port, FLOOR_KEY, http=urllib_http)
        t0 = time.monotonic()
        with self.assertRaises(LinkError):
            client.post_state({'state': 'running'})
        self.assertLess(time.monotonic() - t0, 2.0)
        # The link's final post waits at most that, and never for the long-poll.
        downs = []
        link = floor_helper.FloorLink(client, 'run-1', summary=lambda: {'state': 'completed'},
                                      on_control=lambda c: None, local_seq=lambda: 0, on_link=downs.append,
                                      keepalive_s=30.0, control_wait_ms=20000).start()
        t0 = time.monotonic()
        link.notify()
        link.finish()
        self.assertLess(time.monotonic() - t0, 3.0)
        wait_until(lambda: downs, timeout=5.0, what='down noted')
        self.assertEqual(downs[0], False)


if __name__ == '__main__':
    unittest.main()


class TestHeartbeatFloorLink(_FloorCase):
    """The heartbeat says whether the runner reaches the floor helper (BIMS: Mac Helper Off)."""

    def test_off_when_not_configured(self):
        h, r = self.harness(floor=False)
        self.assertIsNone(r.heartbeat_body()['floorLink'])

    def test_idle_checks_the_helper(self):
        h, r = self.harness()
        self.assertEqual(r.heartbeat_body()['floorLink'], {'up': True})
        self.floor.down = True
        self.assertEqual(r.heartbeat_body()['floorLink'], {'up': False})
        self.floor.down = False
        self.assertEqual(r.heartbeat_body()['floorLink'], {'up': True})

    def test_ping_is_an_empty_control_poll(self):
        h, r = self.harness()
        self.assertTrue(r.floor.ping())
        self.assertEqual(self.floor.states, [])

    def test_during_a_run_it_is_the_links_view(self):
        h, r = self.harness()

        class Link(object):
            up = False
        r.floor_link = Link()
        self.assertEqual(r.heartbeat_body()['floorLink'], {'up': False})
        Link.up = True
        self.assertEqual(r.heartbeat_body()['floorLink'], {'up': True})
