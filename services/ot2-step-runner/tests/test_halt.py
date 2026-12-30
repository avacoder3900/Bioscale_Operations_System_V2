"""0.6.1: an operator Stop halts the OT-2 at once (halt.py): the halt line, and whole runs
where the halt cuts the command in progress short and nothing moves after it."""
import os
import struct
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import halt  # noqa: E402
import programs  # noqa: E402
from harness import Harness  # noqa: E402


class FakeMem(object):
    """4 KiB of GPIO registers: SET/CLR writes change LEV, like the BCM283x."""

    def __init__(self, fsel=1, level=1, pin=18):
        self.buf = bytearray(4096)
        self.pin = pin
        self.writes = []
        self.closed = False
        reg = halt.GPFSEL0 + 4 * (pin // 10)
        struct.pack_into('<I', self.buf, reg, fsel << (3 * (pin % 10)))
        struct.pack_into('<I', self.buf, halt.GPLEV0, (level & 1) << pin)

    def __len__(self):
        return len(self.buf)

    def close(self):
        self.closed = True


def line_on(mem, pulse_s=0.0, sleeps=None):
    sleeps = sleeps if sleeps is not None else []

    def opener():
        return mem

    hl = halt.HaltLine(pin=mem.pin, opener=opener, pulse_s=pulse_s, sleep=lambda s: sleeps.append(
        (s, (struct.unpack_from('<I', mem.buf, halt.GPLEV0)[0] >> mem.pin) & 1)))
    # struct.pack_into on the fake: route through its buffer and mirror SET/CLR into LEV.

    def wr(m, off, val):
        m.writes.append((off, val))
        lev = struct.unpack_from('<I', m.buf, halt.GPLEV0)[0]
        if off == halt.GPCLR0:
            lev &= ~val
        elif off == halt.GPSET0:
            lev |= val
        struct.pack_into('<I', m.buf, halt.GPLEV0, lev)

    hl._wr = wr
    hl._rd = lambda m, off: struct.unpack_from('<I', m.buf, off)[0]
    return hl


class TestHaltLine(unittest.TestCase):
    def test_pulse_low_then_high(self):
        mem = FakeMem()
        sleeps = []
        hl = line_on(mem, pulse_s=0.25, sleeps=sleeps)
        self.assertIsNone(hl.check())
        hl.pulse()
        bit = 1 << 18
        self.assertEqual(mem.writes, [(halt.GPCLR0, bit), (halt.GPSET0, bit)])
        self.assertEqual(sleeps, [(0.25, 0)])          # low while it waited
        self.assertEqual((struct.unpack_from('<I', mem.buf, halt.GPLEV0)[0] >> 18) & 1, 1)
        self.assertTrue(mem.closed)

    def test_refuses_a_pin_that_is_not_an_output(self):
        mem = FakeMem(fsel=0)
        hl = line_on(mem)
        self.assertIn('Not An Output', hl.check())
        with self.assertRaises(halt.HaltError):
            hl.pulse()
        self.assertEqual(mem.writes, [])

    def test_refuses_a_line_already_low(self):
        mem = FakeMem(level=0)
        hl = line_on(mem)
        with self.assertRaises(halt.HaltError):
            hl.pulse()
        self.assertEqual(mem.writes, [])

    def test_unavailable(self):
        def boom():
            raise OSError('no /dev/gpiomem')
        hl = halt.HaltLine(opener=boom)
        self.assertIn('Unavailable', hl.check())
        with self.assertRaises(halt.HaltError):
            hl.pulse()

    def test_from_config(self):
        self.assertIsNone(halt.from_config({'HALT_ON_STOP': '0'}))
        self.assertIsNone(halt.from_config({'HALT_ON_STOP': 'off'}))
        self.assertIsNone(halt.from_config({'HALT_GPIOMEM': '/nonexistent/gpiomem'}))
        here = os.path.abspath(__file__)
        hl = halt.from_config({'HALT_GPIOMEM': here, 'HALT_GPIO': '17'})
        self.assertEqual((hl.pin, hl.path), (17, here))


class FakeHalt(object):
    """Stands in for HaltLine in a whole run: the robot fails the held command, as the Smoothie's
    'ALARM: Kill button pressed' fails the command in progress."""

    def __init__(self, robot_fake, command_type, nth, raises=None):
        self.robot_fake = robot_fake
        self.command_type = command_type
        self.nth = nth
        self.raises = raises
        self.pulses = 0

    def pulse(self):
        if self.raises:
            raise halt.HaltError(self.raises)
        self.pulses += 1
        self.robot_fake.fail_on[self.command_type] = self.nth
        return 250


def notes(h):
    return [e['detail'].get('text') for e in h.events('note')]


def states(h):
    return [e['detail']['state'] for e in h.events('run_state')]


class TestStopHalts(unittest.TestCase):
    def tearDown(self):
        if getattr(self, 'h', None):
            self.h.cleanup()

    def test_stop_mid_step_halts_then_homes_and_runs_the_safe_stop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.executor.halt_line = FakeHalt(h.robot_fake, 'dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        n_before = len(h.robot_fake.commands)
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        self.assertEqual(h.executor.halt_line.pulses, 1)
        after = h.robot_fake.commands[n_before:]
        self.assertEqual(after[0]['status'], 'failed')           # the command the halt cut short
        self.assertIn('Robot Halted: Operator Stop', notes(h))
        # Then a full home (the position is lost) and the usual Safe Stop: wax blown out, tip in the trash.
        safe = [(c[0], c[2]) for c in h.commands() if c[2].startswith('safe.')]
        self.assertEqual(safe, [('home', 'safe.rehome'), ('home', 'safe.lift1'), ('moveToWell', 'safe.tube'),
                                ('blowout', 'safe.blowout'), ('home', 'safe.lift2'),
                                ('moveToAddressableAreaForDropTip', 'safe.drop'), ('dropTipInPlace', 'safe.drop'),
                                ('home', 'safe.home')])
        self.assertEqual(h.commands()[[c[2] for c in h.commands()].index('safe.rehome')][1], {})
        last = h.events('run_state')[-1]
        self.assertEqual((last['detail']['state'], last['ok']), ('stopped', True))
        self.assertEqual(last['detail'].get('reason'), 'Operator Stop')
        self.assertEqual(h.robot_fake.deleted, ['mrun-1'])

    def test_stop_during_setup_home_halts(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('home', 1)
        h.executor.halt_line = FakeHalt(h.robot_fake, 'home', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        # The halted home failed; one full home follows (no program step ran, so no Safe Stop).
        last2 = [(c['commandType'], c['status']) for c in h.robot_fake.commands[-2:]]
        self.assertEqual(last2, [('home', 'failed'), ('home', 'succeeded')])
        self.assertIn('Homing After Halt', notes(h))
        self.assertEqual(h.arm_fake.plays, [])
        self.assertEqual(states(h)[-1], 'stopped')
        self.assertNotIn('Setup Failed', ' '.join(str(e['detail'].get('reason')) for e in h.events('run_state')))
        self.assertEqual(h.robot_fake.deleted, ['mrun-1'])

    def test_halt_that_cannot_pulse_falls_back_to_safe_stop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.executor.halt_line = FakeHalt(h.robot_fake, 'dispenseInPlace', 2, raises='GPIO 18 Already Low')
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        self.assertIn('Robot Not Halted: GPIO 18 Already Low', notes(h))
        safe = [c[0] for c in h.commands() if c[2].startswith('safe.')]
        self.assertEqual(safe[-1], 'home')

    def test_pause_and_recover_never_halt(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        fake = FakeHalt(h.robot_fake, 'dispenseInPlace', 2)
        h.executor.halt_line = fake
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'pause'})
        h.executor.handle_control({'seq': 2, 'action': 'abort'})
        release.set()
        self.assertEqual(h.wait(), 'failed')
        self.assertEqual(fake.pulses, 0)

    def test_no_halt_line_keeps_the_safe_stop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        self.assertIsNone(h.executor.halt_line)
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        self.assertTrue([c for c in h.commands() if c[2].startswith('safe.')])


if __name__ == '__main__':
    unittest.main()
