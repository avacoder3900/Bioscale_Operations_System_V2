"""Stall logging (0.3.10): timed journal lock, quick sections, the watch thread,
robot reply timing, and stall reports written into the run journal."""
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

import programs  # noqa: E402
import stallwatch  # noqa: E402
from harness import Harness  # noqa: E402
from stallwatch import StallWatch, TimedLock, WATCH  # noqa: E402


def slow_uploader_save(lock, hold_s, started):
    with lock:
        started.set()
        time.sleep(hold_s)


class TestTimedLock(unittest.TestCase):
    def setUp(self):
        self.lines = []
        self.w = StallWatch(log=self.lines.append)

    def test_fast_use_reports_nothing(self):
        lk = TimedLock('journal', watch=self.w)
        for _ in range(50):
            with lk:
                pass
        self.assertEqual(self.w.drain(), [])

    def test_slow_hold_and_the_wait_behind_it_name_each_other(self):
        lk = TimedLock('journal', watch=self.w)
        started = threading.Event()
        t = threading.Thread(target=slow_uploader_save, args=(lk, 0.7, started), name='journal-uploader')
        t.start()
        started.wait(2)

        def append():
            with lk:
                pass
        append()
        t.join()
        reps = self.w.drain()
        by = dict((r['type'], r) for r in reps)
        self.assertEqual(by['lock_hold']['op'], 'slow_uploader_save')
        self.assertEqual(by['lock_hold']['thread'], 'journal-uploader')
        self.assertEqual(by['lock_wait']['op'], 'append')
        self.assertEqual(by['lock_wait']['heldBy']['thread'], 'journal-uploader')
        self.assertEqual(by['lock_wait']['heldBy']['op'], 'slow_uploader_save')
        self.assertTrue(by['lock_wait']['text'].startswith('Runner Stall: Waited For Journal Lock In append'))
        self.assertTrue(any('Runner Stall' in line for line in self.lines))

    def test_watch_captures_the_holder_mid_stall(self):
        lk = TimedLock('journal', watch=self.w)
        started = threading.Event()
        t = threading.Thread(target=slow_uploader_save, args=(lk, 1.3, started), name='journal-uploader')
        t.start()
        started.wait(2)
        time.sleep(1.1)
        self.w.tick()
        t.join()
        hold = [r for r in self.w.drain() if r['type'] == 'lock_hold'][0]
        self.assertTrue(any('slow_uploader_save' in f for f in hold['mid']['stack']))
        self.assertIn('journal-uploader', hold['mid']['threads'])
        self.assertIn('at', hold['mid']['system'])
        self.assertIn('end', hold)
        self.assertTrue(any('In Progress' in line for line in self.lines))


class TestWatch(unittest.TestCase):
    def setUp(self):
        self.lines = []
        self.now = [0.0]
        self.w = StallWatch(log=self.lines.append, clock=lambda: self.now[0])

    def test_section_past_its_limit_is_captured_then_reported(self):
        sec = self.w.expect('Record Robot Reply dispenseInPlace', 1.0)
        sec.__enter__()
        self.now[0] = 1.5
        self.w.tick()
        self.now[0] = 7.0
        sec.__exit__(None, None, None)
        rep = self.w.drain()[0]
        self.assertEqual(rep['type'], 'slow_section')
        self.assertEqual(rep['seconds'], 7.0)
        self.assertTrue(rep['mid']['stack'])
        self.assertEqual(rep['text'], 'Runner Stall: Record Robot Reply dispenseInPlace 7.0 s')

    def test_quick_section_reports_nothing(self):
        with self.w.expect('Build Heartbeat', 1.0):
            self.now[0] = 0.2
        self.assertEqual(self.w.drain(), [])

    def test_late_tick_means_the_whole_runner_froze(self):
        self.w.tick()
        self.now[0] = 0.25
        self.w.tick()
        self.assertEqual(self.w.drain(), [])
        self.now[0] = 3.0
        self.w.tick()
        rep = self.w.drain()[0]
        self.assertEqual(rep['type'], 'process_freeze')
        self.assertEqual(rep['seconds'], 2.5)

    def test_slow_call(self):
        self.assertIsNone(self.w.slow('Heartbeat To BIMS', 0.4))
        self.assertEqual(self.w.slow('Heartbeat To BIMS', 4.2)['type'], 'slow_call')

    def test_queue_is_capped(self):
        for i in range(stallwatch.MAX_PENDING + 20):
            self.w.report('slow_call', 'X', 1.0)
        self.assertEqual(len(self.w.drain()), stallwatch.MAX_PENDING)

    def test_system_snapshot_never_raises(self):
        snap = stallwatch.system_snapshot()
        self.assertIn('at', snap)


class TestRunJournal(unittest.TestCase):
    def tearDown(self):
        WATCH.drain()
        h = getattr(self, 'h', None)
        if h:
            h.cleanup()

    def test_robot_commands_carry_reply_timing(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['CART-1'], probes=[(12, 15)])
        self.assertEqual(h.run(), 'completed')
        cmds = h.events('robot_command')
        self.assertTrue(cmds)
        for e in cmds:
            c = e['detail']['client']
            self.assertTrue(c['sentAt'] <= c['replyAt'])
            self.assertIsInstance(c['httpMs'], int)
            self.assertNotIn('_client', e['detail']['command'])

    def test_a_stall_report_lands_in_the_run_journal_as_a_note(self):
        WATCH.drain()
        self.h = h = Harness(programs.build(carts=1), barcodes=['CART-1'], probes=[(12, 15)])
        WATCH.report('lock_wait', 'Waited For Journal Lock In append', 6.9, lock='journal', op='append')
        self.assertEqual(h.run(), 'completed')
        notes = [e for e in h.events('note') if (e.get('detail') or {}).get('stall')]
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]['detail']['text'], 'Runner Stall: Waited For Journal Lock In append 6.9 s')
        self.assertEqual(notes[0]['detail']['stall']['type'], 'lock_wait')
        self.assertEqual(WATCH.pending_count(), 0)


if __name__ == '__main__':
    unittest.main()
