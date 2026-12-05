"""Cart Check (spec §14.22): the Pi's Pre-fetched rules against the shared
vectors, and the executor: Live sends exactly the call and the event of
before; Pre-fetched decides on the Pi, asks BIMS live only for what the
snapshot cannot answer, and journals the basis of every decision."""
import json
import os
import shutil
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import cart_check  # noqa: E402
import programs  # noqa: E402
import program as prog  # noqa: E402
from harness import Harness  # noqa: E402

VECTORS = os.path.join(ROOT, '..', '..', 'src', 'lib', 'step-program', '__vectors__', 'cart-check', 'prefetch.json')


def decisions(h):
    return [e['detail'] for e in h.events('cart') if 'decision' in e['detail']]


class SharedVectorsTest(unittest.TestCase):
    def test_every_case_matches_the_typescript_rules(self):
        with open(VECTORS, encoding='utf-8') as f:
            cases = json.load(f)['cases']
        self.assertGreaterEqual(len(cases), 15)
        for c in cases:
            got = cart_check.decide(c['snapshot'], c['barcode'], c['ageS'], c['maxAgeS'], set(c['filledThisRun']))
            self.assertEqual(got, c['expected'], c['name'])

    def test_program_parser_checks_prefetch(self):
        p = programs.build(carts=1, prefetch=900)
        prog.parse(json.dumps(p))
        bad = programs.build(carts=1, prefetch=0)
        with self.assertRaises(prog.ProgramError):
            prog.parse(json.dumps(bad))


class LiveUnchangedTest(unittest.TestCase):
    def tearDown(self):
        if getattr(self, 'h', None):
            shutil.rmtree(self.h.tmp, ignore_errors=True)

    def test_live_asks_bims_for_every_cart_and_journals_no_basis(self):
        # A snapshot handed to a Live program is ignored.
        self.h = h = Harness(programs.build(carts=2), barcodes=['C1', 'C2'], snapshot=programs.snapshot(['C1', 'C2']))
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual([c['cart'] for c in h.bims_fake.check_calls], [1, 2])
        self.assertEqual(decisions(h), [{'cart': 1, 'barcode': 'C1', 'decision': 'fill', 'reason': None},
                                        {'cart': 2, 'barcode': 'C2', 'decision': 'fill', 'reason': None}])


class PrefetchedTest(unittest.TestCase):
    def tearDown(self):
        if getattr(self, 'h', None):
            shutil.rmtree(self.h.tmp, ignore_errors=True)

    def test_snapshot_carts_are_decided_on_the_pi_with_no_bims_call(self):
        self.h = h = Harness(programs.build(carts=2, prefetch=900), barcodes=['C1', 'C2'],
                             snapshot=programs.snapshot(['C1', 'C2']))
        h.bims_fake.check_down = True   # would pause a Live run
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.bims_fake.check_calls, [])
        got = decisions(h)
        self.assertEqual([(d['decision'], d['basis']['mode'], d['basis']['rule']) for d in got],
                         [('fill', 'prefetched', 'eligible'), ('fill', 'prefetched', 'eligible')])
        self.assertEqual(got[0]['basis']['snapshotTakenAt'], '2026-12-04T12:00:00.000Z')
        self.assertIsInstance(got[0]['basis']['snapshotAgeS'], float)

    def test_a_repeat_barcode_is_skipped_with_the_live_reason(self):
        self.h = h = Harness(programs.build(carts=2, prefetch=900), barcodes=['C1', 'C1'],
                             snapshot=programs.snapshot(['C1']))
        self.assertEqual(h.run(), 'completed', h.states())
        got = decisions(h)
        self.assertEqual(got[1]['decision'], 'skip')
        self.assertEqual(got[1]['reason'], cart_check.repeat_reason('C1'))
        self.assertEqual(got[1]['basis']['rule'], 'repeat')
        self.assertEqual(h.bims_fake.check_calls, [])

    def test_an_unknown_barcode_asks_bims_live(self):
        self.h = h = Harness(programs.build(carts=2, prefetch=900), barcodes=['C1', 'NEW'],
                             decisions={2: 'skip'}, snapshot=programs.snapshot(['C1']))
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual([c['barcode'] for c in h.bims_fake.check_calls], ['NEW'])
        got = decisions(h)
        self.assertEqual(got[1]['decision'], 'skip')
        self.assertEqual(got[1]['basis'], {'mode': 'live', 'why': 'unknown-barcode',
                                           'snapshotTakenAt': '2026-12-04T12:00:00.000Z',
                                           'snapshotAgeS': got[1]['basis']['snapshotAgeS']})

    def test_an_unknown_barcode_with_bims_offline_takes_the_offline_rule(self):
        self.h = h = Harness(programs.build(carts=1, prefetch=900, offline='skip'), barcodes=['NEW'],
                             snapshot=programs.snapshot(['C1']))
        h.bims_fake.check_down = True
        self.assertEqual(h.run(), 'completed', h.states())
        got = decisions(h)
        self.assertEqual((got[0]['decision'], got[0]['reason'], got[0]['basis']['why']), ('skip', 'BIMS Offline', 'unknown-barcode'))

    def test_no_snapshot_asks_bims_live(self):
        self.h = h = Harness(programs.build(carts=1, prefetch=900), barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(len(h.bims_fake.check_calls), 1)
        self.assertEqual(decisions(h)[0]['basis'], {'mode': 'live', 'why': 'no-snapshot', 'snapshotTakenAt': None,
                                                   'snapshotAgeS': None})

    def test_a_snapshot_past_its_max_age_asks_bims_live(self):
        self.h = h = Harness(programs.build(carts=1, prefetch=900), barcodes=['C1'], snapshot=programs.snapshot(['C1']))
        h.executor._snapshot_t0 -= 901   # received 901 s ago
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(len(h.bims_fake.check_calls), 1)
        self.assertEqual(decisions(h)[0]['basis']['why'], 'stale')

    def test_an_empty_read_skips_on_the_pi(self):
        self.h = h = Harness(programs.build(carts=1, prefetch=900), barcodes=[''], snapshot=programs.snapshot(['C1']))
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.bims_fake.check_calls, [])
        d = decisions(h)[0]
        self.assertEqual((d['decision'], d['reason'], d['basis']['rule']), ('skip', 'No Barcode Read', 'no-barcode'))

    def test_robot_commands_equal_a_live_run(self):
        live = Harness(programs.build(carts=2), barcodes=['C1', 'C2'], decisions={2: 'skip'})
        try:
            self.assertEqual(live.run(), 'completed')
            want = live.commands()
        finally:
            shutil.rmtree(live.tmp, ignore_errors=True)
        self.h = h = Harness(programs.build(carts=2, prefetch=900), barcodes=['C1', 'C2'],
                             snapshot=programs.snapshot(['C1']), decisions={2: 'skip'})
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.commands(), want)


if __name__ == '__main__':
    unittest.main()
