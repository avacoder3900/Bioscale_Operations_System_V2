"""Unit tests for step_run.py (the Step Program flag ot2_link's Streamer reads). Stdlib only:

    python -I services/robot-arm/tests_local/test_step_run.py
"""
import importlib.util
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(HERE, "..", "src", "server")
spec = importlib.util.spec_from_file_location("step_run", os.path.join(SERVER, "step_run.py"))
sr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sr)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class StepRunFlagTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.flag = sr.StepRunFlag(clock=self.clock)

    def test_never_set_is_inactive(self):
        self.assertFalse(self.flag.active())
        self.assertEqual(self.flag.snapshot()["active"], False)

    def test_set_is_active_until_ttl(self):
        self.flag.set("run-1", True, 15)
        self.assertTrue(self.flag.active())
        self.clock.t += 14.9
        self.assertTrue(self.flag.active())
        self.clock.t += 0.2
        self.assertFalse(self.flag.active())  # a runner that died stops the skip within its ttl

    def test_refresh_extends(self):
        self.flag.set("run-1", True, 15)
        for _ in range(10):
            self.clock.t += 5
            self.flag.set("run-1", True, 15)
        self.assertTrue(self.flag.active())

    def test_end_clears_at_once(self):
        self.flag.set("run-1", True, 15)
        self.flag.set("run-1", False)
        self.assertFalse(self.flag.active())

    def test_a_late_end_of_another_run_does_not_clear(self):
        self.flag.set("run-2", True, 15)
        self.flag.set("run-1", False)
        self.assertTrue(self.flag.active())

    def test_ttl_is_capped(self):
        self.flag.set("run-1", True, 10_000)
        self.clock.t += sr.MAX_TTL_S + 0.1
        self.assertFalse(self.flag.active())
        self.flag.set("run-1", True, 0)
        self.assertTrue(self.flag.active())  # floor of 1 s
        self.clock.t += 1.1
        self.assertFalse(self.flag.active())

    def test_snapshot_counts_skips(self):
        self.flag.set("run-1", True, 15)
        self.flag.note_skip()
        self.flag.note_skip()
        snap = self.flag.snapshot()
        self.assertEqual(snap["run_id"], "run-1")
        self.assertEqual(snap["runs_reads_skipped"], 2)
        self.assertTrue(snap["active"])


class StreamerBranchTests(unittest.TestCase):
    """ot2_link.py pulls in FastAPI and starts network threads on import, so the
    Streamer's skip is checked on its source: the step-run check sits right
    before the run-list read, guarded, and leaves the loop at idle backoff."""

    def test_skip_is_a_pure_early_branch_before_get_runs(self):
        src = open(os.path.join(SERVER, "ot2_link.py"), encoding="utf-8").read()
        m = re.search(
            r"\n( +)if _step_run is not None and _step_run\.STEP_RUN\.active\(\):\n"
            r"\1    #[^\n]*\n"
            r"\1    _step_run\.STEP_RUN\.note_skip\(\)\n"
            r"\1    backoff = 3\.0\n"
            r"\1    continue\n"
            r"\1cur = self\._current_run\(\)\n", src)
        self.assertIsNotNone(m)
        self.assertEqual(src.count("_step_run.STEP_RUN.active()"), 1)


if __name__ == "__main__":
    unittest.main()
