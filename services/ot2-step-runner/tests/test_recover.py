"""Recover and the end of a run from BIMS (spec §14.19): a run BIMS ended by
Recover (control 'abort') stops with no motion after it, no Safe Stop; a
robot force-reset that deletes the maintenance run mid-run moves nothing
more; check-cart refused because BIMS ended the run never decides on its own."""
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
from harness import Harness  # noqa: E402


def wait_until(pred, timeout=10.0, what='condition'):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return
        time.sleep(0.005)
    raise AssertionError('timed out waiting for %s' % what)


def force_reset(h):
    """What /force-reset does to the robot: delete its maintenance run."""
    rid = h.robot_fake.run_id
    with h.robot_fake.lock:
        h.robot_fake.deleted.append(rid)
        h.robot_fake.run_id = None


def safe_commands(h):
    return [c for c in h.commands() if c[2].startswith('safe.')]


class TestRecover(unittest.TestCase):
    def tearDown(self):
        h = getattr(self, 'h', None)
        if h:
            h.cleanup()

    def test_abort_stops_with_no_safe_stop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'abort'})
        release.set()
        self.assertEqual(h.wait(), 'failed')
        self.assertEqual(h.states()[-1], ('failed', 'Recover'))
        self.assertEqual(safe_commands(h), [])
        # Nothing moved after the command in flight when the Recover came in.
        self.assertEqual(h.robot_fake.commands[-1]['commandType'], 'dispenseInPlace')
        self.assertEqual(h.robot_fake.counts['dispenseInPlace'], 2)
        # The run's own maintenance run (still there: no force-reset yet) is deleted, not moved.
        self.assertEqual(h.robot_fake.deleted, ['mrun-1'])
        # Acknowledged with a run_state carrying its seq.
        ack = [e for e in h.events('run_state') if e['detail'].get('controlSeq') == 1]
        self.assertTrue(ack and ack[0]['detail']['state'] == 'stopping')

    def test_abort_during_safe_stop_halts_before_the_next_move(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        safe_reached, safe_release = h.robot_fake.gate('blowout', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertTrue(safe_reached.wait(10))   # the Safe Stop's blow-out is on the robot
        h.executor.handle_control({'seq': 2, 'action': 'abort'})
        safe_release.set()
        self.assertEqual(h.wait(), 'failed')
        self.assertEqual(h.states()[-1], ('failed', 'Recover'))
        self.assertEqual([c[0] for c in safe_commands(h)], ['home', 'moveToWell', 'blowout'])

    def test_abort_during_setup_moves_nothing(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('loadPipette', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'abort'})
        release.set()
        self.assertEqual(h.wait(), 'failed')
        self.assertEqual(h.command_types(), [])
        self.assertEqual(h.states()[-1], ('failed', 'Recover'))

    def test_abort_while_arm_plays_ends_without_arrival_verdict_or_next_play(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.arm_fake.polls_active = 30
        h.start()
        wait_until(lambda: h.arm_fake.plays, what='the grab to start')
        h.executor.handle_control({'seq': 1, 'action': 'abort'})
        self.assertEqual(h.wait(), 'failed')
        self.assertEqual(h.states()[-1], ('failed', 'Recover'))
        self.assertEqual(len(h.arm_fake.plays), 1)
        self.assertEqual(safe_commands(h), [])

    def test_force_reset_mid_command_moves_nothing_more(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        n = len(h.robot_fake.commands)
        force_reset(h)
        release.set()
        self.assertEqual(h.wait(), 'failed')
        self.assertEqual(len(h.robot_fake.commands), n, 'the robot was sent a command after the force-reset')
        self.assertEqual(safe_commands(h), [])
        self.assertIn('Robot Taken Over', h.events('run_state')[-1]['error'])

    def test_force_reset_before_a_play_fails_the_run(self):
        # BIMS cannot reach the runner (no control comes): the deleted maintenance
        # run fails the run with no Safe Stop. The grab may still play: the OT-2 is
        # at the calibrator, which is no longer a collision zone (§14.23).
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = threading.Event(), threading.Event()
        inner = h.arm_fake.handle
        servos = []

        def handle(method, path, query, body, headers):
            if path == '/servos':
                servos.append(1)
                if len(servos) == 2:   # 1 = preflight's pose check, 2 = the grab's precheck
                    reached.set()
                    release.wait(10)
            return inner(method, path, query, body, headers)
        h.arm_fake.handle = handle
        h.start()
        self.assertTrue(reached.wait(10))
        force_reset(h)
        release.set()
        self.assertEqual(h.wait(), 'failed')
        self.assertLessEqual(len(h.arm_fake.plays), 1)
        self.assertEqual(safe_commands(h), [])

    def test_check_cart_refused_as_ended_holds_instead_of_skipping(self):
        self.h = h = Harness(programs.build(carts=1, offline='skip'), barcodes=['C1'])
        h.bims_fake.check_status = 409
        h.start()
        wait_until(lambda: ('paused', 'Run Ended In BIMS') in h.states(), what='the hold')
        n = len(h.robot_fake.commands)
        plays = list(h.arm_fake.plays)
        h.executor.handle_control({'seq': 1, 'action': 'abort'})
        self.assertEqual(h.wait(), 'failed')
        self.assertEqual(len(h.robot_fake.commands), n)
        self.assertEqual(h.arm_fake.plays, plays)
        self.assertIsNone(h.var('cart.1.decision'))


if __name__ == '__main__':
    unittest.main()
