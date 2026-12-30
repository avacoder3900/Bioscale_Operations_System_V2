"""0.6.7: fewer status reads and no gap between queued commands.

The lookahead is a sliding window (wait for the oldest of `lookahead` queued commands, not all of
them), so the robot always has the next commands while the runner reads, records and sends. A
status read is every 50 ms for the first second when the robot goes idle after the command (flush),
every 100 ms then 200 ms when commands are queued behind it."""
import os
import re
import sys
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import executor as executor_mod  # noqa: E402
import fakes  # noqa: E402
import program as prog  # noqa: E402
import programs  # noqa: E402
import robot as robot_mod  # noqa: E402
from harness import Harness  # noqa: E402
from robot import POLL_FLUSH, POLL_QUEUED, CommandFailed, Robot  # noqa: E402


# ── the poll schedule ────────────────────────────────────────────────────────

class TestPollSchedule(unittest.TestCase):
    def robot(self, takes_s):
        """A robot whose command 'cmd-1' settles takes_s after the wait starts (virtual clock)."""
        clock = {'t': 0.0}
        reads = []

        def http(method, url, body_=None, headers=None, timeout=5.0):
            reads.append(clock['t'])
            status = 'succeeded' if clock['t'] >= takes_s else 'running'
            return fakes._resp(200, {'data': {'id': 'cmd-1', 'status': status}})

        def sleep(s):
            clock['t'] += s
        r = Robot('http://r', http=http, sleep=sleep, clock=lambda: clock['t'])
        r.run_id = 'mrun-1'
        return r, reads, clock

    def wait(self, takes_s, poll):
        r, reads, clock = self.robot(takes_s)
        cmd = r.wait_command({'id': 'cmd-1', 'status': 'queued'}, poll) if poll else r.wait_command({'id': 'cmd-1', 'status': 'queued'})
        self.assertEqual(cmd['status'], 'succeeded')
        return reads, clock['t'] - takes_s

    def test_flush_short_commands_seen_as_fast_as_before(self):
        # Before 0.6.7: a read every 50 ms. A command under 1 s is still seen within 50 ms.
        for takes in (0.03, 0.2, 0.33, 0.6, 0.95):
            reads, late = self.wait(takes, None)
            self.assertLessEqual(late, 0.05 + 1e-9, takes)
            self.assertAlmostEqual(len(reads), takes / 0.05, delta=1, msg=takes)

    def test_flush_long_commands_read_every_100_ms_after_1_s(self):
        reads, late = self.wait(2.5, None)   # a Z home
        self.assertLessEqual(late, 0.1 + 1e-9)
        self.assertAlmostEqual(len(reads), 20 + 15, delta=1)   # 20 in the first second, then 15 over 1.5 s (was 50)

    def test_queued_reads(self):
        reads, late = self.wait(0.3, POLL_QUEUED)
        self.assertAlmostEqual(len(reads), 3, delta=1)       # was 6
        reads, late = self.wait(0.9, POLL_QUEUED)   # a 2.2 uL dispense at 2.457 uL/s
        self.assertAlmostEqual(len(reads), 5 + 2, delta=1)   # was 18
        self.assertLessEqual(late, 0.2 + 1e-9)

    def test_defaults(self):
        self.assertEqual(POLL_FLUSH, (0.05, 1.0, 0.1))
        self.assertEqual(POLL_QUEUED, (0.1, 0.5, 0.2))

    def test_read_retry_still_rides_out_a_silent_robot(self):
        """get_command's 0.6.5 retry (120 s of silence) is untouched by the schedule."""
        clock = {'t': 0.0}
        calls = []

        def http(method, url, body_=None, headers=None, timeout=5.0):
            calls.append(url)
            if len(calls) <= 3:
                clock['t'] += timeout
                raise robot_mod.LinkError('GET %s: timed out' % url)
            return fakes._resp(200, {'data': {'id': 'cmd-1', 'status': 'succeeded'}})
        r = Robot('http://r', http=http, sleep=lambda s: clock.__setitem__('t', clock['t'] + s), clock=lambda: clock['t'])
        r.run_id = 'mrun-1'
        self.assertEqual(r.wait_command({'id': 'cmd-1', 'status': 'queued'}, POLL_QUEUED)['status'], 'succeeded')
        self.assertEqual(r.read_retries, 3)


# ── the window, call by call ─────────────────────────────────────────────────

class ScriptRobot(object):
    """Stands in for robot.Robot at the executor: records enqueue / wait / read order."""
    check = staticmethod(Robot.check)

    def __init__(self, fail_ids=()):
        self.log = []
        self.n = 0
        self.fail_ids = set(fail_ids)
        self.outstanding = 0
        self.max_outstanding = 0

    def _final(self, cid):
        if cid in self.fail_ids:
            return {'id': cid, 'status': 'failed', 'error': {'detail': 'fake failure'}}
        return {'id': cid, 'status': 'succeeded', 'result': {}}

    def enqueue(self, ct, params):
        self.n += 1
        cid = 'c%d' % self.n
        self.log.append(('post', cid))
        self.outstanding += 1
        self.max_outstanding = max(self.max_outstanding, self.outstanding)
        return {'id': cid, 'status': 'queued'}

    def wait_command(self, cmd, poll=POLL_FLUSH):
        self.log.append(('wait', cmd['id'], 'queued' if poll == POLL_QUEUED else 'flush'))
        # The robot runs its queue in order: waiting on one settles everything before it.
        n = int(cmd['id'][1:])
        self.outstanding = max(0, self.n - n) if poll == POLL_QUEUED else 0
        return self._final(cmd['id'])

    def get_command(self, cid):
        self.log.append(('read', cid))
        return self._final(cid)


class TestWindow(unittest.TestCase):
    def setUp(self):
        self.h = Harness(programs.build(carts=1, lookahead=3))
        ex = self.h.executor
        ex.program = prog.parse(self.h.assignment['programJson'])
        ex.pos = {'x': 300.0, 'y': 300.0, 'z': 150.0}
        self.ex = ex

    def tearDown(self):
        self.h.cleanup()

    def send(self, n, start=1):
        for i in range(start, start + n):
            t = {'x': 300.0, 'y': 300.0 - i, 'z': 150.0}
            self.ex.send('s%d' % i, 'moveToCoordinates', {'coordinates': t, 'forceDirect': True}, t)

    def recorded(self):
        return [e['detail']['robotCommandId'] for e in self.h.events('robot_command')]

    def test_waits_for_the_oldest_only(self):
        r = self.ex.robot = ScriptRobot()
        self.send(6)
        self.assertEqual(r.log, [('post', 'c1'), ('post', 'c2'), ('post', 'c3'), ('wait', 'c1', 'queued'),
                                 ('post', 'c4'), ('wait', 'c2', 'queued'), ('post', 'c5'), ('wait', 'c3', 'queued'),
                                 ('post', 'c6'), ('wait', 'c4', 'queued')])
        self.assertLessEqual(r.max_outstanding, 3)
        self.assertEqual(self.recorded(), ['c1', 'c2', 'c3', 'c4'])
        self.assertEqual(self.ex.pos, {'x': 300.0, 'y': 296.0, 'z': 150.0})   # where c4 ends
        self.assertEqual(len(self.ex.inflight), 2)                            # c5, c6 still queued
        self.ex.flush('ot2', None)
        # The flush waits on the newest, then reads the one before it for its own times (as before 0.6.7).
        self.assertEqual(r.log[-2:], [('wait', 'c6', 'flush'), ('read', 'c5')])
        self.assertEqual(self.recorded(), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'])
        self.assertEqual(self.ex.inflight, [])
        self.assertEqual(self.ex.pos, {'x': 300.0, 'y': 294.0, 'z': 150.0})

    def test_lookahead_2(self):
        self.ex.program['runner']['lookahead'] = 2
        r = self.ex.robot = ScriptRobot()
        self.send(3)
        self.assertEqual(r.log, [('post', 'c1'), ('post', 'c2'), ('wait', 'c1', 'queued'), ('post', 'c3'), ('wait', 'c2', 'queued')])
        self.assertLessEqual(r.max_outstanding, 2)

    def test_oldest_failed_settles_the_queue_then_raises(self):
        r = self.ex.robot = ScriptRobot(fail_ids={'c2'})
        with self.assertRaises(CommandFailed):
            self.send(6)
        # c2 failed while c3, c4 were queued: nothing more is sent, the queue is settled and recorded in order.
        self.assertEqual([x for x in r.log if x[0] == 'post'], [('post', 'c1'), ('post', 'c2'), ('post', 'c3'), ('post', 'c4')])
        self.assertIn(('wait', 'c4', 'flush'), r.log)
        self.assertEqual(self.recorded(), ['c1', 'c2', 'c3', 'c4'])
        self.assertEqual(self.ex.pending, [])
        self.assertEqual(self.ex.inflight, [])
        self.assertEqual(self.ex.pos, {'x': 300.0, 'y': 299.0, 'z': 150.0})   # c1's end; nothing after the failure


# ── the window against a robot that takes time ───────────────────────────────

class TimedRobot(fakes.FakeRobot):
    """FakeRobot whose commands run one after another and take time: a status read says
    'running' until the command's end, and a waitUntilComplete POST returns at its end."""

    def __init__(self, durations):
        fakes.FakeRobot.__init__(self)
        self.durations = durations
        self.timing = {}      # id -> (posted, start, end)
        self._free = 0.0
        self._tlock = threading.Lock()
        self.reads = 0

    def handle(self, method, path, query, body, headers):
        if method == 'GET' and '/commands/' in path:
            self.reads += 1
            r = fakes.FakeRobot.handle(self, method, path, query, body, headers)
            t = self.timing.get(path.rsplit('/', 1)[1])
            if r.ok and t and time.monotonic() < t[2]:
                data = dict(r.json['data'])
                data['status'] = 'running'
                return fakes._resp(200, {'data': data})
            return r
        if method == 'POST' and path.endswith('/commands') and body:
            posted = time.monotonic()
            r = fakes.FakeRobot.handle(self, method, path, query, body, headers)
            if r.ok:
                d = self.durations.get(body['data']['commandType'], 0.0)
                with self._tlock:
                    start = max(posted, self._free)
                    end = start + d
                    self._free = end
                    self.timing[r.json['data']['id']] = (posted, start, end)
                if query.get('waitUntilComplete') == 'true':
                    time.sleep(max(0.0, end - time.monotonic()))
            return r
        return fakes.FakeRobot.handle(self, method, path, query, body, headers)


class TestNoGapInAHoleRun(unittest.TestCase):
    HOLE = re.compile(r'\.h(\d+)\.(hop|rise|down|dispense)$')

    def setUp(self):
        # The fake's commands take 60 ms, so the queued reads are scaled to match: 20 ms here is to a
        # 60 ms command what 100 ms is to B07's 0.3 s rise / hop / down (2026-12-08: hops 0.33-0.37 s).
        self._poll = executor_mod.POLL_QUEUED
        executor_mod.POLL_QUEUED = (0.02, 0.5, 0.04)

    def tearDown(self):
        executor_mod.POLL_QUEUED = self._poll

    def test_robot_never_waits_for_the_runner_between_holes(self):
        h = Harness(programs.build(carts=1, lookahead=3), barcodes=['C1'])
        timed = TimedRobot({'moveToCoordinates': 0.06, 'dispenseInPlace': 0.06})
        timed.on_move = h.serial.moved
        h.router.add(fakes.ROBOT_URL, timed)
        h.robot_fake = timed
        try:
            self.assertEqual(h.run(60), 'completed', h.states())
            rows = [(e['stepId'], e['detail']['robotCommandId']) for e in h.events('robot_command') if e['stepId']]
            gaps = []
            for (prev_sid, prev_id), (sid, cid) in zip(rows, rows[1:]):
                m = self.HOLE.search(sid)
                # From the first hole's dispense on, every command of the hole run follows the one before it
                # (the first hole's down comes after the arrive settle delay, a flush by design).
                if not m or (m.group(1) == '1' and m.group(2) == 'down'):
                    continue
                gaps.append((sid, timed.timing[cid][1] - timed.timing[prev_id][2]))
            self.assertTrue(len(gaps) >= 6, gaps)
            # The command was queued before the one ahead of it ended: start == the previous end.
            late = [(s, round(g, 3)) for s, g in gaps if g > 0.001]
            self.assertEqual(late, [])
        finally:
            h.cleanup()


if __name__ == '__main__':
    unittest.main()
