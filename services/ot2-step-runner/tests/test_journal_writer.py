"""0.6.6: the run journal's background writer. append() never waits on the disk (B07 2026-12-10:
a 13 s SD card freeze held the OT-2 track 6.3 s inside append's flush); run_state and sync()
still return only once their events are on disk."""
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

from journal import Journal  # noqa: E402


class StalledFile(object):
    """Wraps the journal's file: write() blocks until `go` is set, as a frozen SD card does."""

    def __init__(self, f):
        self.f = f
        self.go = threading.Event()
        self.writes = 0

    def write(self, data):
        self.go.wait(10)
        self.writes += 1
        return self.f.write(data)

    def __getattr__(self, name):
        return getattr(self.f, name)


def lines(path):
    with open(path) as f:
        return [json.loads(x) for x in f if x.strip()]


class TestJournalWriter(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.j = Journal(self.dir, 'run1')

    def tearDown(self):
        try:
            self.j.close()
        finally:
            shutil.rmtree(self.dir, ignore_errors=True)

    def test_append_returns_while_the_disk_is_stalled(self):
        stalled = StalledFile(self.j._f)
        self.j._f = stalled
        t0 = time.monotonic()
        for i in range(50):
            self.j.append('ot2', 'ot2.c1.s%d' % i, 'step_start')
        self.assertLess(time.monotonic() - t0, 0.5)
        self.assertEqual([e['seq'] for e in self.j.pending()], list(range(1, 51)))
        stalled.go.set()
        self.j.sync()
        self.assertEqual([e['seq'] for e in lines(self.j.path)], list(range(1, 51)))

    def test_run_state_waits_until_on_disk(self):
        stalled = StalledFile(self.j._f)
        self.j._f = stalled
        done = threading.Event()

        def state():
            self.j.append('runner', None, 'run_state', True, {'state': 'paused'})
            done.set()

        threading.Thread(target=state, daemon=True).start()
        self.assertFalse(done.wait(0.3))
        stalled.go.set()
        self.assertTrue(done.wait(5))
        self.assertEqual(lines(self.j.path)[-1]['kind'], 'run_state')

    def test_events_on_disk_in_seq_order_from_many_threads(self):
        def burst(track):
            for i in range(100):
                self.j.append(track, '%s.%d' % (track, i), 'step_end')

        ts = [threading.Thread(target=burst, args=(t,)) for t in ('ot2', 'arm', 'runner')]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.j.sync()
        self.assertEqual([e['seq'] for e in lines(self.j.path)], list(range(1, 301)))

    def test_close_writes_everything_and_reopen_continues(self):
        for i in range(5):
            self.j.append('ot2', 's%d' % i, 'step_start')
        self.j.close()
        j2 = Journal(self.dir, 'run1')
        try:
            self.assertEqual(j2.next_seq, 6)
            self.assertEqual(len(j2.events), 5)
        finally:
            j2.close()

    def test_append_after_close_is_refused(self):
        self.j.close()
        with self.assertRaises(ValueError):
            self.j.append('ot2', 's', 'step_start')


if __name__ == '__main__':
    unittest.main()
