"""Whole runs against the fakes (spec §7.9): every step type, pause/resume,
stop and Safe Stop, the arm link watchdog, BIMS offline, checkCart's offline
policy, the stamp check, preflight refusals, failures and the live guards."""
import json
import os
import shutil
import tempfile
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
import programs  # noqa: E402
import robot_state  # noqa: E402
import tube_model  # noqa: E402
from harness import Harness  # noqa: E402


def wait_until(pred, timeout=10.0, what='condition'):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return
        time.sleep(0.005)
    raise AssertionError('timed out waiting for %s' % what)


def started(h, step_id):
    return lambda: any(e['kind'] == 'step_start' and e['stepId'] == step_id for e in list(h.journal.events))


def prog_walk(steps):
    import program as prog
    return prog.walk(steps)


def states(h):
    return [s for s, _ in h.states()]


EXPECTED_1CART_WAX = (
    ['home', 'home', 'pickUpTip']
    + ['home'] + ['moveToCoordinates'] * 17 + ['home']          # probe: X read 12 (coarse 10, 20, back 10, 11, 12), Y read 15 (10, 20, back 10, 11..15)
    + ['home', 'moveToWell', 'aspirate',                       # park_for(1): lift, tube top, the engine aspirate
       'moveToWell', 'touchTip', 'dispense', 'moveToWell']       # settle ritual, park
    + ['home', 'moveToCoordinates']                              # lift, scan position
    + ['moveToWell', 'touchTip', 'dispense']                     # first batch: settle ritual
    + ['home', 'moveToCoordinates', 'moveToCoordinates', 'dispenseInPlace']
    + ['moveToCoordinates', 'moveToCoordinates', 'dispenseInPlace'] * 3
    + ['home', 'blowout']                                        # leave the stage, blow out at the tube
    + ['home', 'moveToWell', 'moveToWell']                       # park_for(2, clear_of=1): last cart, no aspirate
    + ['home', 'moveToWell']                                     # finish: blow out skipped, tip empty
    + ['home', 'moveToAddressableAreaForDropTip', 'dropTipInPlace', 'home'])


class TestWholeRuns(unittest.TestCase):
    def tearDown(self):
        h = getattr(self, 'h', None)
        if h:
            h.cleanup()

    def test_wax_1cart_exact_sequence(self):
        p = programs.build(carts=1)
        self.h = h = Harness(p, barcodes=['CART-1'], probes=[(12, 15)], baseline=(0.0, 0.0))
        self.assertEqual(h.run(), 'completed')
        self.assertEqual(h.command_types(), EXPECTED_1CART_WAX)
        self.assertEqual(states(h), ['preflight', 'running', 'completed'])
        cmds = h.commands()
        # Setup: definitions, offsets, pipette, racks
        self.assertEqual([c['commandType'] for c in h.robot_fake.commands[:3]], ['loadPipette', 'loadLabware', 'loadLabware'])
        self.assertEqual(h.robot_fake.commands[1]['params']['location'], {'slotName': '11'})
        self.assertEqual(h.robot_fake.commands[2]['params']['location'], {'slotName': '10'})
        self.assertEqual(list(h.robot_fake.offsets.values()), [programs.TUBE_OFFSET])
        # Real ids from loadPipette / loadLabware on every command
        self.assertTrue(all(c[1].get('pipetteId') in (None, 'pip-real-1') for c in cmds))
        lift = cmds[1]
        self.assertEqual(lift[1], {'axes': ['rightZ']})
        self.assertEqual(cmds[0][1], {})
        pick = cmds[2][1]
        self.assertEqual(pick, {'pipetteId': 'pip-real-1', 'labwareId': 'lw-11-real', 'wellName': 'A1',
                                'wellLocation': {'origin': 'top', 'offset': {'x': 0.0, 'y': 0.0, 'z': 0.0}}})
        # Aspirate at the tube model's depth (the .py's source_volume before the aspirate)
        m = p['setup']['tubeModel']
        asp = [c for c in cmds if c[2] == 'ot2.start.park1.aspirate']
        below = tube_model.tube_depth_for(m, p['setup']['sourceVolume'], 6.4 + 11.5)
        # One engine aspirate at the well location (spec §14.2): the engine prepares the plunger.
        self.assertEqual([c[0] for c in asp], ['aspirate'])
        self.assertEqual(asp[0][1], {'pipetteId': 'pip-real-1', 'labwareId': 'lw-10-real', 'wellName': 'A3',
                                     'wellLocation': {'origin': 'top', 'offset': {'x': 0.0, 'y': 0.0, 'z': -below}},
                                     'volume': 17.9, 'flowRate': 7.56})
        self.assertNotIn('prepareToAspirate', h.command_types())
        self.assertNotIn('aspirateInPlace', h.command_types())
        # Park: tube_depth_for(source, max(loaded, remainder))
        park = [c for c in cmds if c[2] == 'ot2.start.park1.park'][0][1]
        self.assertAlmostEqual(park['wellLocation']['offset']['z'],
                               -tube_model.park_depth(m, p['setup']['sourceVolume'], 17.9, 11.5))
        # Holes get the probe adjust (x -1.3, y -1.6)
        arrive = [c for c in cmds if c[2] == 'ot2.c1.fill.b1.h1.arrive'][0][1]
        self.assertAlmostEqual(arrive['coordinates']['x'], 200.0 - 1.3)
        self.assertAlmostEqual(arrive['coordinates']['y'], 132.0 - 1.6)
        self.assertEqual(arrive['coordinates']['z'], 105.0)
        self.assertFalse(arrive['forceDirect'])
        hop = [c for c in cmds if c[2] == 'ot2.c1.fill.b1.h2.hop'][0][1]
        self.assertTrue(hop['forceDirect'])
        disp = [c for c in cmds if c[0] == 'dispenseInPlace'][0][1]
        self.assertEqual(disp, {'pipetteId': 'pip-real-1', 'volume': 1.6, 'flowRate': 2.457})
        touch = [c for c in cmds if c[0] == 'touchTip'][0][1]
        self.assertEqual(touch['wellLocation'], {'origin': 'top', 'offset': {'x': 0.0, 'y': 0.0, 'z': -2.3}})
        drip = [c for c in cmds if c[0] == 'dispense'][0][1]
        self.assertEqual((drip['volume'], drip['flowRate'], drip['wellName']), (0.25, 3.78, 'A3'))
        drop = [c for c in cmds if c[0] == 'moveToAddressableAreaForDropTip'][0][1]
        # The params the recordings show (spec §14.3)
        self.assertEqual(drop, {'pipetteId': 'pip-real-1', 'addressableAreaName': 'fixedTrash',
                                'offset': {'x': 0.0, 'y': 0.0, 'z': 0.0}, 'forceDirect': False,
                                'alternateDropLocation': True, 'ignoreTipConfiguration': True})
        self.assertEqual(touch['radius'], 1.0)
        self.assertEqual(touch['speed'], 60.0)
        # Final park after the last cart: nothing loaded -> the remainder's depth
        last_park = [c for c in cmds if c[2] == 'ot2.c1.next.park'][0][1]
        self.assertAlmostEqual(last_park['wellLocation']['offset']['z'],
                               -tube_model.park_depth(m, p['setup']['sourceVolume'] - 6.4, 0, 11.5))
        # Cart bookkeeping events
        carts = [e['detail'] for e in h.events('cart')]
        self.assertEqual(carts, [{'cart': 1, 'barcode': 'CART-1'},
                                 {'cart': 1, 'barcode': 'CART-1', 'decision': 'fill', 'reason': None},
                                 {'cart': 1, 'outcome': 'filled'}])
        self.assertEqual(h.bims_fake.check_calls[0]['barcode'], 'CART-1')
        tips = h.events('tips')
        self.assertEqual(tips[0]['detail'], {'used': ['A1'], 'nextTipIndex': 1})
        # The tracker file moved on
        with open(os.path.join(h.tmp, 'tip_tracker_testhost.json')) as f:
            self.assertEqual(json.load(f)['next_tip_index'], 1)
        # Arm: uploads, then grab and withdraw with arrival checks
        plays = [(m, pth, s) for m, pth, b, s in h.arm.log if pth == '/replay/start']
        self.assertEqual([s for _, _, s in plays], ['arm.grab1', 'arm.c1.withdraw'])
        start = [b for m, pth, b, s in h.arm.log if pth == '/replay/start'][0]
        self.assertEqual(start, {'source': 'recordings/sp-abcd1234-arm.grab1.jsonl', 'loops': 1,
                                 'triggered_by': {'_id': 'step-runner', 'username': 'Step Runner'},
                                 'enforce_preflight': True, 'preflight_tolerance_steps': 50})
        restores = [b for m, pth, b, s in h.arm.log if pth == '/recordings/restore']
        self.assertTrue(all(r['replace'] is True for r in restores))
        # The maintenance run was deleted at the end
        self.assertEqual(h.robot_fake.deleted, ['mrun-1'])
        # Every robot command journalled with its id and duration
        rc = h.events('robot_command')
        self.assertTrue(all(e['detail']['robotCommandId'] and e['durationMs'] == 10 for e in rc))

    def test_wax_3cart_fill_skip_fill_chain_grab(self):
        p = programs.build(carts=3, chain=True)
        self.h = h = Harness(p, barcodes=['C1', 'C2', 'C3'], decisions={1: 'fill', 2: 'skip', 3: 'fill'})
        self.assertEqual(h.run(), 'completed', h.states())
        plays = [s for m, pth, b, s in h.arm.log if pth == '/replay/start']
        self.assertEqual(plays, ['arm.grab1', 'arm.c1.withdrawgrab', 'arm.c2.fail', 'arm.c2.skip.grab', 'arm.c3.withdraw'])
        outcomes = [e['detail'] for e in h.events('cart') if 'outcome' in e['detail']]
        self.assertEqual(outcomes, [{'cart': 1, 'outcome': 'filled'}, {'cart': 2, 'outcome': 'skipped'},
                                    {'cart': 3, 'outcome': 'filled'}])
        types = h.command_types()
        self.assertEqual(types.count('dispenseInPlace'), 8)
        self.assertEqual(types.count('aspirate'), 2)   # start-up + after cart 1 (cart 2 skipped keeps it)
        # After a blow-out the next aspirate is still the one engine aspirate (it prepares the plunger itself)
        self.assertNotIn('prepareToAspirate', types)
        cmds = h.commands()
        i = [c[0] for c in cmds].index('blowout')
        after = [c for c in cmds[i:] if c[0] == 'aspirate'][0]
        self.assertLess(after[1]['wellLocation']['offset']['z'], 0)
        # Skip path: cart 2 still holds the batch, so its park keeps the loaded depth
        m = p['setup']['tubeModel']
        sv_after_1 = p['setup']['sourceVolume'] - 6.4
        park2 = [c for c in cmds if c[2] == 'ot2.c2.skip.park'][0][1]
        self.assertAlmostEqual(park2['wellLocation']['offset']['z'], -tube_model.park_depth(m, sv_after_1, 17.9, 11.5))
        # Wind-down after a filled last cart: blow out skipped (tip empty)
        self.assertFalse([c for c in cmds if c[2] == 'ot2.end.blowout'])
        self.assertAlmostEqual(h.var('sourceVolume'), p['setup']['sourceVolume'] - 2 * 6.4)

    def test_safe_height(self):
        p = programs.build(carts=1, lift_mode='safeHeight')
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        cmds = h.commands()
        scan_lift = [c for c in cmds if c[2] == 'ot2.c1.scan.lift'][0]
        self.assertEqual(scan_lift[0], 'moveToCoordinates')
        park = [c for c in cmds if c[2] == 'ot2.start.park1.park'][0][1]
        self.assertTrue(scan_lift[1]['forceDirect'])
        self.assertEqual(scan_lift[1]['coordinates']['z'], 125.0)
        # Rises straight up over where the park left the tip
        pos = h.robot_fake._position('moveToWell', park)
        self.assertAlmostEqual(scan_lift[1]['coordinates']['x'], pos['x'])
        self.assertAlmostEqual(scan_lift[1]['coordinates']['y'], pos['y'])
        end = [c for c in cmds if c[2] == 'ot2.c1.fill.b1.end'][0]
        self.assertEqual(end[0], 'moveToCoordinates')
        self.assertAlmostEqual(end[1]['coordinates']['x'], 182.0 - 1.3)
        # Lifts the arm may overlap stay full Z homes
        self.assertEqual([c for c in cmds if c[2] == 'ot2.c1.next.lift'][0][0], 'home')

    def test_safe_height_below_y_floor_lifts_fully(self):
        # The park leaves the tip over the tube (y ~ 300): a floor above it makes the scan lift a full Z home.
        p = programs.build(carts=1, lift_mode='safeHeight', safe_min_y=350.0)
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        cmds = h.commands()
        self.assertEqual([c for c in cmds if c[2] == 'ot2.c1.scan.lift'][0][0], 'home')
        notes = [e for e in h.events('note') if e.get('stepId') == 'ot2.c1.scan.lift']
        self.assertTrue(any('Y Floor' in str(e.get('detail') or e.get('text') or e) for e in notes), notes)

    def test_safe_height_move_below_y_floor_homes_first(self):
        # The lift is above the floor (tube, y ~ 300) but the scan point (y 140) is below it: a Z home before the move.
        p = programs.build(carts=1, lift_mode='safeHeight', safe_min_y=200.0)
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        scan = [c[0] for c in h.commands() if c[2] in ('ot2.c1.scan.lift', 'ot2.c1.scan.move')]
        self.assertEqual(scan, ['moveToCoordinates', 'home', 'moveToCoordinates'])

    def test_safe_height_without_y_floor_lifts_fully(self):
        p = programs.build(carts=1, lift_mode='safeHeight', safe_min_y=None)
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual([c for c in h.commands() if c[2] == 'ot2.c1.scan.lift'][0][0], 'home')

    def test_lift_to_z_right_after_home_sends_nothing(self):
        p = programs.build(carts=1)
        start = p['tracks']['ot2']
        i = [k for k, s in enumerate(start) if s['type'] == 'home'][0]
        start.insert(i + 1, {'id': 'ot2.start.high', 'label': 'Lift', 'type': 'lift', 'toZ': 140})
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual([c for c in h.commands() if c[2] == 'ot2.start.high'], [])
        notes = [e for e in h.events('note') if e.get('stepId') == 'ot2.start.high']
        self.assertTrue(notes, 'expected an Already Above Lift Height note')

    def test_every_step_type_extras_arm_chute(self):
        p = programs.build(carts=2, extras=True, scan_source='arm-chute')
        p['tracks']['ot2'].insert(1, {'id': 'ot2.start.pause', 'type': 'pausePoint', 'label': 'Check', 'message': 'Check Deck'})
        p['tracks']['ot2'].insert(1, {'id': 'ot2.start.note', 'type': 'note', 'label': 'Note', 'text': 'Hello'})
        self.h = h = Harness(p, barcodes=['C1', 'C2'], decisions={1: 'skip', 2: 'fill'})
        h.start()
        wait_until(lambda: ('paused', 'Check Deck') in h.states(), what='pause point')
        n = len(h.robot_fake.commands)
        time.sleep(0.1)
        self.assertEqual(len(h.robot_fake.commands), n)
        h.executor.handle_control({'seq': 1, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        paths = [(m, pth, b) for m, pth, b, s in h.arm.log if s in ('arm.end.fire', 'arm.end.conveyor')]
        self.assertEqual(paths[0], ('POST', '/gpio/pulse', {'pin': 17, 'ms': 300}))
        self.assertEqual(paths[1], ('POST', '/conveyor/pulse', {'ms': 500}))
        self.assertTrue(all(pth == '/conveyor/status' for m, pth, b in paths[2:]))
        scans = [b for m, pth, b, s in h.arm.log if pth == '/barcode/scan']
        self.assertEqual(scans, [{'timeout_ms': 3000}, {'timeout_ms': 3000}])
        self.assertEqual([e['detail']['text'] for e in h.events('note') if e['stepId'] == 'arm.end.note'], ['Line Done'])
        # Cart 1 skipped -> fail play carries fires -> /gpio/status pre-check before it
        before_fail = [pth for m, pth, b, s in h.arm.log if s == 'arm.c1.fail']
        self.assertEqual(before_fail[:2], ['/servos', '/gpio/status'])
        # Cart 1 skipped and kept its batch, so cart 2 filled from it: one aspirate in the run.
        self.assertEqual(h.command_types().count('aspirate'), 1)

    def test_lookahead_2(self):
        p = programs.build(carts=1, lookahead=2)
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.command_types(), EXPECTED_1CART_WAX)
        queued = [q for (m, path, q, b) in h.robot_fake.requests if path.endswith('/commands') and m == 'POST'
                  and q.get('waitUntilComplete') == 'false']
        self.assertTrue(queued)

    def test_lookahead_never_queues_probe_moves(self):
        # Each calibrator read must follow the 0.1 mm step it checks: probe
        # moves wait until done even when the program allows lookahead.
        p = programs.build(carts=1, lookahead=4)
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        sweeps = [q for (m, path, q, b) in h.robot_fake.requests
                  if m == 'POST' and path.endswith('/commands') and b
                  and b['data']['commandType'] == 'moveToCoordinates' and b['data']['params'].get('speed') == 5.0]
        self.assertTrue(sweeps)
        self.assertTrue(all(q.get('waitUntilComplete') == 'true' for q in sweeps))


class TestControl(unittest.TestCase):
    def tearDown(self):
        h = getattr(self, 'h', None)
        if h:
            h.cleanup()

    def test_pause_resume(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('moveToCoordinates', 18)   # the scan move
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'pause'})
        release.set()
        wait_until(lambda: h.executor.state == 'paused')
        time.sleep(0.15)
        n = len(h.robot_fake.commands)
        time.sleep(0.2)
        self.assertEqual(len(h.robot_fake.commands), n, 'robot moved while paused')
        h.executor.handle_control({'seq': 1, 'action': 'resume'})  # stale seq: ignored
        time.sleep(0.05)
        self.assertEqual(h.executor.state, 'paused')
        h.executor.handle_control({'seq': 2, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed')
        self.assertEqual(h.command_types(), EXPECTED_1CART_WAX)
        self.assertEqual(states(h), ['preflight', 'running', 'paused', 'running', 'completed'])

    def test_stop_runs_safe_stop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        safe = [(c[0], c[2]) for c in h.commands() if c[2].startswith('safe.')]
        self.assertEqual(safe, [('home', 'safe.lift1'), ('moveToWell', 'safe.tube'), ('blowout', 'safe.blowout'),
                                ('home', 'safe.lift2'), ('moveToAddressableAreaForDropTip', 'safe.drop'),
                                ('dropTipInPlace', 'safe.drop'), ('home', 'safe.home')])
        self.assertEqual(safe and h.commands()[-1][1], {})
        st = states(h)
        self.assertEqual(st[-1], 'stopped')
        self.assertIn('stopping', st)
        # Nothing of the program ran after the stop's current step
        prog_after = [c[2] for c in h.commands() if c[2].startswith('ot2.c1.fill.b1.h3')]
        self.assertEqual(prog_after, [])
        self.assertEqual(h.robot_fake.deleted, ['mrun-1'])

    def test_reagent_fields_drive_the_run(self):
        """0.7.0: a clamped tube model, the reagent tracker file, a bottom blow-out and the
        Safe Stop's 'held' tube resolved to the tube the tip drew from."""
        p = programs.build(carts=1)
        tm = dict(p['setup']['tubeModel'], lookup='clamped')
        p['meta']['fluid'] = 'reagent'
        p['setup']['tubeModel'] = tm
        p['setup']['tubeModels'] = [tm]
        p['setup']['sourceVolumes'] = {'A3': p['setup']['sourceVolume']}
        p['setup']['tipTracker'] = 'reagent'
        for st in p['safeStop']:
            if st['type'] in ('moveToWell', 'blowOut'):
                st['well'] = 'held'
            if st['type'] == 'blowOut':
                st.update(origin='bottom', offset={'x': 0, 'y': 0, 'z': 2.4})
        self.h = h = Harness(p, barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        cmds = h.commands()
        asp = [c for c in cmds if c[2] == 'ot2.start.park1.aspirate'][0][1]
        self.assertEqual(asp['wellLocation']['offset']['z'], -tube_model.clamped_depth(tm, p['setup']['sourceVolume'], asp['volume']))
        safe = dict((c[2], c[1]) for c in cmds if c[2] in ('safe.tube', 'safe.blowout'))
        self.assertEqual(safe['safe.tube']['wellName'], 'A3')
        self.assertEqual(safe['safe.blowout']['wellName'], 'A3')
        self.assertEqual(safe['safe.blowout']['wellLocation'], {'origin': 'bottom', 'offset': {'x': 0.0, 'y': 0.0, 'z': 2.4}})
        self.assertTrue(os.path.exists(os.path.join(h.tmp, 'tip_tracker_reagent_testhost.json')))
        self.assertFalse(os.path.exists(os.path.join(h.tmp, 'tip_tracker_testhost.json')))

    def test_stop_with_no_tip_skips_blowout_and_drop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        # 0.3.4: the tip clear at setup sends one home first, so the program's 2nd home is the 3rd.
        reached, release = h.robot_fake.gate('home', 3)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        safe = [c[0] for c in h.commands() if c[2].startswith('safe.')]
        self.assertEqual(safe, ['home', 'moveToWell', 'home', 'home'])

    def test_stop_during_setup_starts_nothing_more(self):
        """0.3.6 (first Stop on B07, 2026-12-07): a Stop during the tip clear's home ends the run there:
        no trash move, no eject, no arm move to the start pose, no program step."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.arm_fake.positions[0] += 999
        reached, release = h.robot_fake.gate('home', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        types = [c[0] for c in h.commands(step_ids=False)]
        self.assertEqual(types[-1], 'home')
        self.assertNotIn('moveToAddressableAreaForDropTip', types)
        self.assertEqual(h.arm_fake.plays, [])
        self.assertEqual(h.robot_fake.deleted, ['mrun-1'])

    def test_arm_link_lost_auto_pause(self):
        from arm import ArmClient
        from watchdog import ArmWatchdog
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        dogs = []

        def factory(lost_ms, on_lost, on_back):
            wd = ArmWatchdog(ArmClient(fakes.ARM_URL, 'arm-key', http=h.router), 300, on_lost, on_back, period_s=0.05)
            dogs.append(wd)
            return wd
        h.watchdog_factory = factory
        # Hold the OT-2 at the scan so the arm is idle in its waitFor when the cable goes.
        h.bims_fake.check_down = True
        h.start()
        wait_until(started(h, 'arm.c1.wait.decided'), what='arm idle')
        h.arm_fake.down = True
        wait_until(lambda: any(e['kind'] == 'link' and e['detail'].get('peer') == 'arm' and not e['ok']
                               for e in list(h.journal.events)), what='link lost event')
        wait_until(lambda: ('paused', 'Arm Link Lost') in h.states() or ('paused', 'BIMS Offline') in h.states())
        h.executor.handle_control({'seq': 1, 'action': 'resume'})   # refused while the link is down
        time.sleep(0.1)
        self.assertEqual(h.executor.state, 'paused')
        self.assertTrue([e for e in h.events('note') if 'Resume Refused: Arm Link Down' in e['detail']['text']])
        h.arm_fake.down = False
        wait_until(lambda: any(e['kind'] == 'link' and e['ok'] for e in list(h.journal.events)), what='link back')
        time.sleep(0.1)
        self.assertEqual(h.executor.state, 'paused')   # stays paused until Resume
        h.bims_fake.check_down = False
        h.executor.handle_control({'seq': 2, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertFalse(dogs[0].is_alive() and dogs[0]._stop_evt.is_set() is False)

    def test_refused_resume_is_acknowledged_with_a_run_state(self):
        # BIMS acks a control only from a run_state carrying its controlSeq: a
        # Resume the runner refuses (or that changes nothing) must still answer.
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('moveToCoordinates', 18)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'resume'})   # not paused: no effect
        acked = [e for e in h.events('run_state') if e['detail'].get('controlSeq') == 1]
        self.assertTrue(acked)
        self.assertEqual(acked[-1]['detail']['state'], 'running')
        h.executor.watchdog = type('W', (), {'up': False})()
        h.executor.handle_control({'seq': 2, 'action': 'pause'})
        h.executor.handle_control({'seq': 3, 'action': 'resume'})   # refused: arm link down
        refused = [e for e in h.events('run_state') if e['detail'].get('controlSeq') == 3]
        self.assertTrue(refused)
        self.assertEqual(refused[-1]['detail']['state'], 'paused')
        self.assertIn('Resume Refused', refused[-1]['detail']['reason'])
        h.executor.watchdog = None
        h.executor.handle_control({'seq': 4, 'action': 'resume'})
        release.set()
        self.assertEqual(h.wait(), 'completed', h.states())

    def test_arrival_read_lost_link_pauses_then_rereads(self):
        from http_util import LinkError
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        real = h.arm.arrival
        calls = []

        def flaky(*a, **k):
            calls.append(1)
            if len(calls) == 1:
                raise LinkError('cable out')
            return real(*a, **k)
        h.arm.arrival = flaky
        h.start()
        wait_until(lambda: ('paused', 'Arm Link Lost') in h.states(), what='pause on lost arrival read')
        h.executor.handle_control({'seq': 1, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertEqual(len(h.arm_fake.plays), len(set(h.arm_fake.plays)), 'a play was repeated')
        self.assertEqual(len(calls), len(h.arm_fake.plays) + 1)   # one re-read, never a replay

    def test_pause_during_setup_never_reports_running_first(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('loadPipette', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'pause'})
        release.set()
        time.sleep(0.2)
        self.assertEqual(h.executor.state, 'paused')
        self.assertEqual(h.command_types(), [], 'a program step ran while paused')
        h.executor.handle_control({'seq': 2, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertEqual(states(h), ['preflight', 'paused', 'running', 'completed'])

    def test_stop_during_setup_moves_nothing(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('loadPipette', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        self.assertEqual(h.command_types(), [])
        self.assertEqual(h.robot_fake.deleted, ['mrun-1'])
        self.assertEqual(states(h)[-1], 'stopped')

    def test_check_cart_offline_pause_then_resume(self):
        self.h = h = Harness(programs.build(carts=1, offline='pause'), barcodes=['C1'])
        h.bims_fake.check_down = True
        h.start()
        wait_until(lambda: ('paused', 'BIMS Offline') in h.states(), what='BIMS offline pause')
        h.bims_fake.check_down = False
        h.executor.handle_control({'seq': 1, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertEqual(h.var('cart.1.decision'), 'fill')
        self.assertGreaterEqual(len(h.bims_fake.check_calls), 2)

    def test_check_cart_offline_skip(self):
        self.h = h = Harness(programs.build(carts=1, offline='skip'), barcodes=['C1'])
        h.bims_fake.check_down = True
        self.assertEqual(h.run(), 'completed', h.states())
        dec = [e['detail'] for e in h.events('cart') if 'decision' in e['detail']]
        self.assertEqual(dec, [{'cart': 1, 'barcode': 'C1', 'decision': 'skip', 'reason': 'BIMS Offline'}])
        self.assertEqual([s for m, pth, b, s in h.arm.log if pth == '/replay/start'], ['arm.grab1', 'arm.c1.fail'])

    def test_bims_offline_run_continues_journal_uploads_later(self):
        self.h = h = Harness(programs.build(carts=1, offline='skip'), barcodes=['C1'], uploader=True)
        h.bims_fake.down = True   # BIMS unreachable for the whole run
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertFalse(h.uploader.upload_once())
        self.assertEqual(h.bims_fake.all_events('run-1'), [])
        h.bims_fake.down = False
        while h.uploader.upload_once():
            pass
        got = h.bims_fake.all_events('run-1')
        self.assertEqual(len(got), len(h.journal.events))
        self.assertEqual([e['seq'] for e in got], list(range(1, len(got) + 1)))
        self.assertTrue(all(b <= 200 for b in h.bims_fake.batches))
        self.assertEqual(got[-1]['detail']['state'], 'completed')

    def test_tiprack_empty_pause(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'], tracker=96 - 1)
        # tracker 95 -> the start-up pick takes H12, then the probe's fresh-tip retry finds the rack empty
        h.serial.probes = [(45, 2), (10, 10)]
        h.start()
        wait_until(lambda: ('paused', 'Tiprack Empty') in h.states(), what='tiprack empty')
        h.executor.handle_control({'seq': 1, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        used = [e['detail']['used'][0] for e in h.events('tips')]
        self.assertEqual(used, ['H12', 'A1'])
        with open(os.path.join(h.tmp, 'tip_tracker_testhost.json')) as f:
            self.assertEqual(json.load(f)['next_tip_index'], 1)

    def test_no_tip_detected_pause(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.serial.probes = [(None, None), (10, 10)]
        h.start()
        wait_until(lambda: ('paused', 'No Tip Detected') in h.states(), what='no tip pause')
        h.executor.handle_control({'seq': 1, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertEqual(h.var('adjust'), {'x': -1.1, 'y': -1.1})

    # ── 0.6.3 Skip Tip Calibration Error ──
    def _skip_run(self, skip, probes, last_adjust):
        d = tempfile.mkdtemp(prefix='steprunner-state-')
        self.addCleanup(shutil.rmtree, d, True)
        state = os.path.join(d, 'robot_state.json')
        if last_adjust is not None:
            robot_state.save(state, {'clean': False, 'probeAdjust': last_adjust})
        h = Harness(programs.build(carts=1), barcodes=['C1'], state_path=state)
        h.serial.probes = probes
        if skip:
            h.assignment['skipTipCalError'] = True
        return h, state

    @staticmethod
    def _notes(h):
        return [str(e['detail'].get('text')) for e in h.events('note')]

    @staticmethod
    def _probe_moves(h):
        return [(c, p) for (c, p, sid) in h.commands() if sid and sid.endswith('.probe')]

    def test_skip_tip_cal_error_makes_the_real_moves_with_no_tip(self):
        # A real tip whose switches trip at steps 10/10 gives adjust -1.1/-1.1 (baseline 0, 0).
        real = self._skip_run(False, [(10, 10)], {'x': -1.1, 'y': -1.1})[0]
        self.addCleanup(real.cleanup)
        self.assertEqual(real.run(), 'completed', real.states())
        self.assertEqual(real.var('adjust'), {'x': -1.1, 'y': -1.1})
        # No tip at all (the switches never click), the box on: the same moves, no pause, the same adjust.
        self.h = h = self._skip_run(True, [(None, None)], {'x': -1.1, 'y': -1.1})[0]
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertNotIn(('paused', 'No Tip Detected'), h.states())
        self.assertEqual(h.var('adjust'), {'x': -1.1, 'y': -1.1})
        self.assertTrue(self._probe_moves(real))
        self.assertEqual(self._probe_moves(h), self._probe_moves(real))
        self.assertTrue(any('Switches Stood In At Last Calibration' in n for n in self._notes(h)))

    def test_skip_tip_cal_error_keeps_the_last_real_calibration(self):
        self.h = h = None
        h, state = self._skip_run(True, [(None, None)], None)
        self.h = h
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertTrue(any('No Earlier Calibration' in n for n in self._notes(h)))
        self.assertIsNone(robot_state.load(state).get('probeAdjust'))

    def test_without_the_box_no_tip_still_pauses(self):
        self.h = h = self._skip_run(False, [(None, None), (10, 10)], {'x': -1.1, 'y': -1.1})[0]
        h.start()
        wait_until(lambda: ('paused', 'No Tip Detected') in h.states(), what='no tip pause')
        h.executor.handle_control({'seq': 1, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())

    def test_try_again_at_while_paused_no_tip(self):
        """0.3.9: paused at No Tip Detected, Try Again At C4: clear the phantom tip, pick up C4, probe again."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.serial.probes = [(None, None), (10, 10)]
        h.start()
        wait_until(lambda: ('paused', 'No Tip Detected') in h.states(), what='no tip pause')
        h.executor.handle_control({'seq': 1, 'action': 'retryTip:C4'})
        self.assertEqual(h.wait(), 'completed', h.states())
        picks = [c[1]['wellName'] for c in h.commands() if c[0] == 'pickUpTip']
        self.assertEqual(picks[:2], ['A1', 'C4'])
        types = [c[0] for c in h.commands()]
        i = types.index('pickUpTip', types.index('pickUpTip') + 1)
        # The phantom tip is cleared over the trash before the new pick-up.
        j = types.index('dropTipInPlace')
        self.assertLess(j, i)
        self.assertEqual(types[j - 1], 'moveToAddressableAreaForDropTip')
        # The rack counts down the columns: C4 is index 26, so the next tip is D4 (27).
        self.assertEqual(h.events('tips')[1]['detail'], {'used': ['C4'], 'nextTipIndex': 27})
        notes = [e['detail']['text'] for e in h.events('note')]
        self.assertIn('Grab Tip From C4', notes)
        self.assertIn('Trying Again At C4', notes)

    def test_try_again_at_before_the_probe_skips_the_pause(self):
        """Pressed while the probe is still looking: no No Tip Detected pause, the retry happens straight away."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.serial.probes = [(None, None), (10, 10)]
        reached, release = h.robot_fake.gate('moveToCoordinates', 3)   # the probe's first sweep step
        h.start()
        self.assertTrue(reached.wait(10))
        self.assertTrue(h.executor.tip_unverified)
        h.executor.handle_control({'seq': 1, 'action': 'retryTip:B2'})
        release.set()
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertNotIn(('paused', 'No Tip Detected'), h.states())
        self.assertEqual([c[1]['wellName'] for c in h.commands() if c[0] == 'pickUpTip'][:2], ['A1', 'B2'])

    def test_try_again_refused_after_the_tip_is_checked(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'retryTip:C4'})
        release.set()
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertIn('Grab Tip Refused: Tip Already Checked', [e['detail']['text'] for e in h.events('note')])
        self.assertEqual(len([c for c in h.commands() if c[0] == 'pickUpTip']), 1)

    def test_try_again_refused_for_a_slot_not_in_the_rack(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.serial.probes = [(None, None), (10, 10)]
        h.start()
        wait_until(lambda: ('paused', 'No Tip Detected') in h.states(), what='no tip pause')
        h.executor.handle_control({'seq': 1, 'action': 'retryTip:Z9'})
        self.assertIn('Grab Tip Refused: No Slot Z9', [e['detail']['text'] for e in h.events('note')])
        self.assertEqual(h.executor.state, 'paused')
        h.executor.handle_control({'seq': 2, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())

    def test_baseline_unreadable_pause_then_zero(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'], baseline_ok=False)
        h.start()
        wait_until(lambda: ('paused', 'Calibrator Baseline Unreadable') in h.states(), what='baseline pause')
        h.executor.handle_control({'seq': 1, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())
        self.assertEqual(h.var('adjust'), {'x': -1.3, 'y': -1.6})


class TestRefusalsAndFailures(unittest.TestCase):
    def tearDown(self):
        h = getattr(self, 'h', None)
        if h:
            h.cleanup()

    def refused(self, h, reason):
        self.assertEqual(h.run(), 'failed')
        self.assertEqual(h.states()[-1], ('failed', reason))
        self.assertEqual(h.robot_fake.commands, [])
        self.assertEqual(h.arm_fake.plays, [])

    def test_stamp_mismatch(self):
        self.h = h = Harness(programs.build())
        h.executor.assignment['stamp'] = '0' * 64
        self.refused(h, 'Program Stamp Mismatch')
        self.assertIsNone(h.robot_fake.run_id)

    def test_dry_program_refused_before_any_motion(self):
        """0.6.8: real fills only. An old dry program fails as Program Refused; nothing moves."""
        p = programs.build(carts=2)
        p['meta']['fluid'] = 'dry'
        for st in prog_walk(p['tracks']['ot2']):
            if 'draw' in st:
                st['draw'] = False
        self.h = h = Harness(p, barcodes=['C1', 'C2'])
        self.refused(h, 'Program Refused: Dry Runs Are Not Supported')
        self.assertIsNone(h.robot_fake.run_id)

    def test_program_tampered_after_stamp(self):
        self.h = h = Harness(programs.build())
        h.executor.assignment['programJson'] = h.executor.assignment['programJson'].replace('"carts": 1', '"carts": 2')
        self.refused(h, 'Program Stamp Mismatch')

    def _left_open(self, cmds, **kw):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'], config={'takeover_wait_s': 0.5, 'takeover_poll_s': 0.01})
        h.robot_fake.foreign_run = 'bims-home-run'
        h.robot_fake.foreign_commands = [{'commandType': t, 'status': st, 'completedAt': '2026-12-07T22:58:44Z'} for t, st in cmds]
        for k, v in kw.items():
            setattr(h.robot_fake, k, v)
        return h

    def test_idle_left_open_run_is_ended_and_the_run_goes_on(self):
        """0.3.8: the Run tab's Home left its maintenance run open: Start ends it and opens its own."""
        h = self._left_open([('loadPipette', 'succeeded'), ('home', 'succeeded'), ('savePosition', 'succeeded')])
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.robot_fake.deleted[0], 'bims-home-run')
        note = [e['detail'] for e in h.events('note') if (e.get('detail') or {}).get('endedRunId')][0]
        self.assertEqual(note['text'], 'Ended Open Maintenance Run bims-home-run (Last: savePosition 2026-12-07T22:58:44Z)')
        self.assertEqual([c['commandType'] for c in note['lastCommands']], ['loadPipette', 'home', 'savePosition'])

    def test_left_open_run_mid_move_waits_for_the_command_then_ends_it(self):
        h = self._left_open([('home', 'succeeded'), ('moveRelative', 'running')], foreign_busy_reads=3)
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.robot_fake.deleted[0], 'bims-home-run')

    def test_left_open_run_still_moving_refuses(self):
        h = self._left_open([('moveRelative', 'running')], foreign_busy_forever=True)
        self.refused(h, 'Robot Busy: Command Running')
        self.assertNotIn('bims-home-run', h.robot_fake.deleted)

    def test_left_open_run_that_will_not_end_refuses(self):
        h = self._left_open([('home', 'succeeded')], foreign_undeletable=True)
        self.refused(h, 'Robot Busy')

    def test_protocol_run_active(self):
        self.h = h = Harness(programs.build())
        h.robot_fake.protocol_runs = [{'id': 'r1', 'current': True, 'status': 'paused'}]
        self.refused(h, 'Protocol Run Active')

    def test_terminal_protocol_run_is_fine(self):
        self.h = h = Harness(programs.build(), barcodes=['C1'])
        h.robot_fake.protocol_runs = [{'id': 'r1', 'current': True, 'status': 'succeeded'}]
        self.assertEqual(h.run(), 'completed')

    def test_arm_not_answering(self):
        self.h = h = Harness(programs.build())
        h.arm_fake.down = True
        self.refused(h, 'Arm Not Answering')

    def _two_mounts(self, **kw):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.robot_fake.instruments = [{'mount': 'left', 'instrumentName': 'p300_single_gen2'},
                                    {'mount': 'right', 'instrumentName': 'p20_single_gen2'}]
        for k, v in kw.items():
            setattr(h.robot_fake, k, v)
        return h

    def test_tip_clear_ejects_both_mounts_back_to_back(self):
        """0.3.7: one move over the trash, then the p20's eject and the p300's eject with nothing between."""
        h = self._two_mounts()
        self.assertEqual(h.run(), 'completed', h.states())
        cmds = h.commands(step_ids=False)
        loads = [c[1] for c in cmds if c[0] == 'loadPipette']
        self.assertEqual(loads, [{'pipetteName': 'p20_single_gen2', 'mount': 'right'},
                                 {'pipetteName': 'p300_single_gen2', 'mount': 'left'}])
        i = [c[0] for c in cmds].index('moveToAddressableAreaForDropTip')
        self.assertEqual([(c[0], c[1].get('pipetteId')) for c in cmds[i:i + 3]],
                         [('moveToAddressableAreaForDropTip', 'pip-real-1'), ('dropTipInPlace', 'pip-real-1'),
                          ('dropTipInPlace', 'pip-real-left')])
        # The program itself never uses the other pipette.
        self.assertFalse(any(c[1].get('pipetteId') == 'pip-real-left' for c in cmds[i + 3:]))

    def test_other_mount_eject_refused_in_place_moves_it_over_the_trash(self):
        h = self._two_mounts(fail_on={'dropTipInPlace': 2})
        self.assertEqual(h.run(), 'completed', h.states())
        cmds = [(c[0], c[1].get('pipetteId')) for c in h.commands(step_ids=False)]
        i = cmds.index(('dropTipInPlace', 'pip-real-left'))
        self.assertEqual(cmds[i:i + 3], [('dropTipInPlace', 'pip-real-left'), ('moveToAddressableAreaForDropTip', 'pip-real-left'),
                                         ('dropTipInPlace', 'pip-real-left')])
        self.assertIn('Other Mount Eject Refused In Place: Moving It Over The Trash', [e['detail']['text'] for e in h.events('note')])

    def test_one_mount_only_clears_just_that_one(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(len([c for c in h.commands(step_ids=False) if c[0] == 'loadPipette']), 1)

    def test_arm_off_start_pose_is_moved_there_after_tip_clear(self):
        """0.3.5: off the start pose at preflight: one smooth play to it, after the tip clear, then the run goes on."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        start = list(h.arm_fake.positions)
        h.arm_fake.positions[0] += 999
        h.arm_fake.positions[2] += 60
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.arm_fake.plays[0], 'step-runner-go-to-start')
        rec = h.arm_fake.recordings['step-runner-go-to-start']['jsonl'].splitlines()
        frames = [json.loads(l) for l in rec if '"frame"' in l]
        self.assertEqual(frames[0]['goal'][0], start[0] + 999)
        self.assertEqual(frames[-1]['goal'], [int(v) for v in start])
        steps = [max(abs(b - a) for a, b in zip(f0['goal'], f1['goal'])) for f0, f1 in zip(frames, frames[1:])]
        self.assertLessEqual(max(steps), 20)  # smooth: no jump between frames at 30 Hz
        notes = [e['detail']['text'] for e in h.events('note')]
        self.assertIn('Arm At Start Pose', notes)
        # The tip clear's eject came before the arm moved.
        kinds = [(e['kind'], (e.get('detail') or {}).get('commandType') or (e.get('detail') or {}).get('text')) for e in h.events()]
        self.assertLess(kinds.index(('robot_command', 'dropTipInPlace')), kinds.index(('note', 'Arm At Start Pose')))

    def test_arm_still_off_start_pose_after_move_refuses(self):
        self.h = h = Harness(programs.build())
        h.arm_fake.positions[2] += 60
        h.arm_fake.end_pose_of['step-runner-go-to-start'] = [p + 200 for p in h.arm_fake.positions]
        self.assertEqual(h.run(), 'failed')
        self.assertEqual(h.states()[-1], ('failed', 'Arm Not At Start Pose'))

    def test_arm_torque_off_is_turned_on_in_place(self):
        """0.3.3: torque off at the start is turned on with the Pi's hold route (no jump), then the run goes on."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.arm_fake.torque = False
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(h.arm_fake.holds, 1)
        self.assertIn('Arm Torque Turned On', [e['detail']['text'] for e in h.events('note')])
        self.assertFalse(any(m == 'POST' and pth == '/torque' for m, pth, b in h.arm_fake.calls))

    def test_arm_torque_off_without_hold_route_refuses(self):
        """A Pi without /servos/hold: never a plain torque-on (it would jump), refuse as before."""
        self.h = h = Harness(programs.build())
        h.arm_fake.torque = False
        h.arm_fake.no_hold_route = True
        self.refused(h, 'Arm Torque Off')

    def test_leftover_tip_cleared_before_any_step(self):
        """0.3.4: home, trash 40 mm above the rim, eject (0.3.12: no plunger home), then the program's own first step."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        types = [c[0] for c in h.commands(step_ids=False)]
        first_pick = types.index('pickUpTip')
        i = types.index('moveToAddressableAreaForDropTip')
        self.assertLess(i, first_pick)
        self.assertEqual(types[i - 1:i + 3], ['home', 'moveToAddressableAreaForDropTip', 'dropTipInPlace', 'home'])
        # That last home is the program's first step, not a second one from the clear.
        steps = [c[2] for c in h.commands(step_ids=False)]
        self.assertIsNone(steps[i + 1])
        self.assertTrue(str(steps[i + 2]).endswith('ot2.start.home'), steps[i + 2])
        clear = [e['detail'] for e in h.events('robot_command')
                 if e['detail']['commandType'] in ('moveToAddressableAreaForDropTip', 'dropTipInPlace')][:2]
        self.assertEqual(clear[0]['params']['offset'], {'x': 0.0, 'y': 0.0, 'z': 40.0})
        self.assertIs(clear[0]['params']['alternateDropLocation'], False)
        self.assertIs(clear[1]['params']['homeAfter'], False)   # 0.3.12: no plunger home after the eject
        self.assertIn('Clearing Any Tip Left On: No Robot State', [e['detail']['text'] for e in h.events('note')])
        # Nothing on the arm moved before the tip was cleared.
        self.assertEqual(h.arm_fake.plays[0], 'sp-abcd1234-arm.grab1')

    def test_replay_fire_off(self):
        self.h = h = Harness(programs.build())
        h.arm_fake.replay_fire = False
        self.refused(h, 'Arm Replay Fire Off')

    def test_scanner_bridge_down(self):
        self.h = h = Harness(programs.build())
        h.bridge_fake.down = True
        self.refused(h, 'Scanner Bridge Not Answering')

    def test_calibrator_missing(self):
        self.h = h = Harness(programs.build())
        h.calibrator._open = lambda port: (_ for _ in ()).throw(IOError('no device'))
        h.calibrator._clock = iter([0, 100, 200, 300]).__next__
        self.refused(h, 'Calibrator Not Found')

    def test_arrival_miss_fails_without_retry(self):
        p = programs.build(carts=1)
        self.h = h = Harness(p, barcodes=['C1'])
        h.arm_fake.arrival_miss.add('sp-abcd1234-arm.grab1')
        self.assertEqual(h.run(), 'failed')
        self.assertEqual(h.states()[-1][1], 'Arm Did Not Arrive')
        self.assertEqual(h.arm_fake.plays, ['sp-abcd1234-arm.grab1'])
        safe = [c[0] for c in h.commands() if c[2].startswith('safe.')]
        self.assertEqual(safe[-1], 'home')
        # 0.3.2: the miss is logged with each servo's delta.
        arr = [e for e in h.events('note') if (e.get('detail') or {}).get('arrival')]
        self.assertEqual(len(arr), 1)
        self.assertFalse(arr[0]['ok'])
        self.assertTrue(arr[0]['detail']['text'].startswith('Arm Missed  S1 +500'), arr[0]['detail']['text'])
        s1 = arr[0]['detail']['servos'][0]
        self.assertEqual((s1['servo'], s1['delta'], s1['miss']), (1, 500.0, True))
        self.assertEqual(arr[0]['detail']['worstDelta'], 500.0)

    def test_arrival_logged_on_every_pass(self):
        """0.3.2: every arrival check leaves a note with the servo deltas, pass or miss."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        self.assertEqual(h.run(), 'completed')
        arr = [e for e in h.events('note') if (e.get('detail') or {}).get('arrival')]
        self.assertEqual(len(arr), len(h.arm_fake.plays))
        for e in arr:
            self.assertTrue(e['ok'])
            self.assertEqual(e['track'], 'arm')
            self.assertTrue(e['detail']['text'].startswith('Arm Arrived  S1 '), e['detail']['text'])
            self.assertEqual([r['servo'] for r in e['detail']['servos']], [1, 2, 3, 4, 5])
            self.assertFalse(any(r['miss'] for r in e['detail']['servos']))

    def test_robot_command_failure_safe_stop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.robot_fake.fail_on = {'dispenseInPlace': 2}
        self.assertEqual(h.run(), 'failed')
        reason = h.states()[-1][1]
        self.assertTrue(reason.startswith('Robot Command Failed'), reason)
        safe = [c[0] for c in h.commands() if c[2].startswith('safe.')]
        self.assertEqual(safe, ['home', 'moveToWell', 'blowout', 'home', 'moveToAddressableAreaForDropTip',
                                'dropTipInPlace', 'home'])
        failed = [e for e in h.events('robot_command') if not e['ok']]
        self.assertEqual(failed[0]['detail']['commandType'], 'dispenseInPlace')

    def test_safe_stop_failure_reports_both(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.robot_fake.fail_on = {'dispenseInPlace': 1, 'blowout': 1}
        self.assertEqual(h.run(), 'failed')
        last = h.events('run_state')[-1]
        self.assertIn('Safe Stop Failed', last['error'])
        self.assertIn('Robot Command Failed', last['error'])
        # Left where it is: nothing after the failed blow-out
        self.assertEqual(h.commands()[-1][0], 'blowout')

    def test_robot_taken_over(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.robot_fake.taken_over_after = 10
        self.assertEqual(h.run(), 'failed')
        self.assertIn('Robot Taken Over', json.dumps(h.events('run_state')[-1]))
        self.assertEqual(h.robot_fake.deleted, [])   # not ours to delete
        self.assertFalse([c for c in h.commands() if c[2].startswith('safe.')])

    def test_wait_timeout(self):
        # The arm never signals onStage:1; the OT-2's wait has a 0.2 s limit.
        p2 = programs.build(carts=1)
        p2['tracks']['arm'] = [s for s in p2['tracks']['arm'] if s['type'] != 'signal']
        for s in p2['tracks']['ot2']:
            if s['type'] == 'waitFor':
                s['timeoutS'] = 0.2
        self.h = h = Harness(p2, barcodes=['C1'])
        self.assertEqual(h.run(), 'failed')
        self.assertEqual(h.states()[-1][1], 'Wait Timed Out: onStage:1')

    def test_wait_never_times_out_while_paused(self):
        # A pause has no time limit (spec §7.3): the arm's decided:1 wait (0.3 s
        # limit here) must not fail while the run is paused for longer.
        p2 = programs.build(carts=1)
        for s in prog_walk(p2['tracks']['arm']):
            if s['type'] == 'waitFor':
                s['timeoutS'] = 0.3
        self.h = h = Harness(p2, barcodes=['C1'])
        reached, release = h.robot_fake.gate('moveToCoordinates', 18)   # the scan move
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'pause'})
        release.set()
        wait_until(lambda: h.executor.state == 'paused')
        time.sleep(0.8)
        self.assertEqual(h.executor.state, 'paused', h.states())
        h.executor.handle_control({'seq': 2, 'action': 'resume'})
        self.assertEqual(h.wait(), 'completed', h.states())

    def test_runner_shutdown_is_not_recorded_as_operator_stop(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        self.assertTrue(h.executor.control.stop('Runner Shutdown'))   # what Runner.stop does
        h.executor._emit_run_state('stopping', 'Runner Shutdown')
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        self.assertEqual(h.states()[-1], ('stopped', 'Runner Shutdown'))

    def test_control_poller_waits_between_empty_answers(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        calls = []

        class Instant(object):
            def control(self, run_id, after, wait_ms):
                calls.append(1)
                return None   # BIMS has the run as ended: 204 at once
        h.executor.bims = Instant()
        h.executor.config['control_min_interval_s'] = 0.25
        th = threading.Thread(target=h.executor._control_poller, daemon=True)
        th.start()
        time.sleep(0.6)
        h.executor._done.set()
        th.join(2)
        self.assertLessEqual(len(calls), 4)

    def test_live_guard_dispense_more_than_held(self):
        p = programs.build(carts=1)
        for s in p['tracks']['ot2']:
            if s['type'] == 'ifDecision':
                for f in s['fill']:
                    if f['type'] == 'dispense':
                        f['volume'] = 50.0
                        break
        self.h = h = Harness(p, barcodes=['C1'])
        self.assertEqual(h.run(), 'failed')
        self.assertEqual(h.states()[-1][1], 'Dispense More Than Held')
        self.assertNotIn('dispenseInPlace', h.command_types())

    def test_live_guard_ot2_allows_calibrator_while_arm_plays(self):
        # §14.23: the calibrator is not a collision zone, so the grab may overlap the probe.
        p = programs.build(carts=1)
        p['tracks']['ot2'].insert(1, {'id': 'ot2.homed', 'type': 'signal', 'label': 'Homed', 'name': 'homed'})
        p['tracks']['arm'][0] = {'id': 'arm.wait.homed', 'type': 'waitFor', 'label': 'Wait', 'name': 'homed'}
        self.h = h = Harness(p, barcodes=['C1'])
        h.arm_fake.polls_active = 20   # a 2 s play
        reached, release = h.robot_fake.gate('pickUpTip', 1)
        h.start()
        self.assertTrue(reached.wait(10))
        wait_until(lambda: h.arm_fake.plays, what='the grab to start')
        release.set()
        self.assertEqual(h.wait(), 'completed')
        self.assertNotIn('Collision Guard: Arm Moving', [s[1] for s in h.states()])

    def test_live_guard_arm_refuses_play_while_ot2_in_stage(self):
        p = programs.build(carts=1)
        p['tracks']['ot2'][1:1] = [
            {'id': 'ot2.into.stage', 'type': 'move', 'label': 'Into Stage', 'to': {'x': 200.0, 'y': 140.0, 'z': 105.0},
             'direct': False, 'zone': 'stage'},
            {'id': 'ot2.instage', 'type': 'signal', 'label': 'In Stage', 'name': 'inStage'},
            {'id': 'ot2.instage.wait', 'type': 'delay', 'label': 'Delay', 'seconds': 0.5}]
        p['tracks']['arm'][0] = {'id': 'arm.wait.instage', 'type': 'waitFor', 'label': 'Wait', 'name': 'inStage'}
        self.h = h = Harness(p, barcodes=['C1'], config={'delay_scale': 1.0})
        self.assertEqual(h.run(), 'failed')
        self.assertEqual(h.states()[-1][1], 'Collision Guard: OT-2 In Arm Zone')
        self.assertEqual(h.arm_fake.plays, [])


if __name__ == '__main__':
    unittest.main()
