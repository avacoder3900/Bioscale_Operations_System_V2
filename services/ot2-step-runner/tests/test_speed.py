"""0.3.12 speed changes: home and tip clear only when needed (robot_state.py), ejects without a
plunger home, no per-step "still mine?" read (a run-gone answer ends the run as Robot Taken
Over), touch tip settings from the program, and lookahead 3."""
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import fakes  # noqa: E402
import program as prog  # noqa: E402
import programs  # noqa: E402
import robot_state  # noqa: E402
from harness import Harness  # noqa: E402
from http_util import LinkError  # noqa: E402
from robot import CommandFailed, Robot, RunGone  # noqa: E402

CLEAN = {'runId': 'run-0', 'startedAt': '2026-12-08T10:00:00.000Z', 'endedAt': '2026-12-08T10:05:00.000Z',
         'endState': 'completed', 'reason': None, 'clean': True, 'tipDropped': True,
         'position': {'x': 340.0, 'y': 350.0, 'z': 80.0}, 'probeAdjust': {'x': -1.3, 'y': -1.6},
         'pipette': {'name': 'p20_single_gen2', 'mount': 'right'}}
PIP = {'name': 'p20_single_gen2', 'mount': 'right'}


def notes(h):
    return [e['detail'].get('text') for e in h.events('note')]


def setup_types(h):
    """Command types sent before the program's first step."""
    out = []
    for e in h.events():
        if e['kind'] == 'step_start':
            break
        if e['kind'] == 'robot_command':
            out.append(e['detail']['commandType'])
    return out


class TestHomeDecisionTable(unittest.TestCase):
    def decide(self, last=CLEAN, pipette=PIP, used=False, run=None, motors=None, pos=None, raises=()):
        calls = []

        def reader(name, value):
            def f():
                calls.append(name)
                if name in raises:
                    raise RuntimeError('unreadable')
                return value
            return f
        motors = motors if motors is not None else {a: True for a in ('x', 'y', 'z_l', 'z_r', 'p_l', 'p_r')}
        pos = pos if pos is not None else dict(CLEAN['position'])
        why, p = robot_state.decide(last, pipette, used, reader('runs', run), reader('motors', motors), reader('pos', pos))
        return why, calls

    def test_skip_when_everything_matches(self):
        self.assertEqual(self.decide(), (None, ['runs', 'motors', 'pos']))

    def test_no_state_file(self):
        self.assertEqual(self.decide(last=None), ('No Robot State', []))

    def test_last_run_not_clean(self):
        for end, reason, want in (('stopped', 'Operator Stop', 'Last Run Stopped'), ('failed', 'Arm Did Not Arrive', 'Last Run Failed'),
                                  ('failed', 'Recover', 'Last Run Recovered')):
            last = dict(CLEAN, endState=end, reason=reason, clean=False)
            self.assertEqual(self.decide(last=last), (want, []))

    def test_completed_but_tip_not_dropped(self):
        self.assertEqual(self.decide(last=dict(CLEAN, tipDropped=False, clean=False))[0], 'Last Run Kept Its Tip')
        self.assertEqual(self.decide(last=dict(CLEAN, tipDropped=False))[0], 'Last Run Kept Its Tip')

    def test_pipette_changed(self):
        self.assertEqual(self.decide(pipette={'name': 'p300_single_gen2', 'mount': 'right'})[0], 'Pipette Changed')

    def test_robot_used_by_another_maintenance_run(self):
        self.assertEqual(self.decide(used=True), ('Robot Used Since Last Run', []))

    def test_protocol_run_since(self):
        why, calls = self.decide(run={'id': 'p1', 'createdAt': '2026-12-08T10:06:00.000Z'})
        self.assertEqual((why, calls), ('Protocol Run Since Last Run', ['runs']))
        # created during our last run counts too
        self.assertEqual(self.decide(run={'id': 'p1', 'createdAt': '2026-12-08T10:01:00Z'})[0], 'Protocol Run Since Last Run')
        # an older one does not
        self.assertIsNone(self.decide(run={'id': 'p0', 'createdAt': '2026-12-07T09:00:00Z'})[0])

    def test_runs_unreadable(self):
        self.assertEqual(self.decide(raises=('runs',))[0], 'Protocol Runs Unreadable')

    def test_motors(self):
        self.assertEqual(self.decide(motors={'x': True, 'y': False, 'z_l': True, 'z_r': True})[0], 'Motors Disengaged')
        self.assertEqual(self.decide(motors={'x': True, 'y': True, 'z': True})[0], 'Motors Disengaged')
        # plungers (b, c) do not matter
        self.assertIsNone(self.decide(motors={'x': True, 'y': True, 'z_l': True, 'z_r': True, 'p_l': False, 'p_r': False})[0])
        self.assertEqual(self.decide(raises=('motors',)), ('Motors Unreadable', ['runs', 'motors']))

    def test_position(self):
        self.assertEqual(self.decide(raises=('pos',))[0], 'Position Unknown')
        self.assertEqual(self.decide(last=dict(CLEAN, position=None))[0], 'No Saved Position')
        moved = dict(CLEAN['position'], y=350.6)
        self.assertEqual(self.decide(pos=moved)[0], 'Gantry Moved Since Last Run')
        self.assertIsNone(self.decide(pos=dict(CLEAN['position'], z=80.4))[0])

    def test_probe_off(self):
        self.assertAlmostEqual(robot_state.probe_off_mm({'x': 0.0, 'y': -1.6}, CLEAN), 1.3)
        self.assertIsNone(robot_state.probe_off_mm({'x': 0.0, 'y': 0.0}, dict(CLEAN, probeAdjust=None)))

    def test_save_is_atomic_and_loads_back(self):
        d = tempfile.mkdtemp()
        try:
            path = robot_state.path_in(d)
            self.assertTrue(robot_state.save(path, CLEAN))
            self.assertEqual(robot_state.load(path), CLEAN)
            self.assertFalse(os.path.exists(path + '.tmp'))
            with open(path, 'w') as f:
                f.write('{torn')
            self.assertIsNone(robot_state.load(path))
        finally:
            shutil.rmtree(d, ignore_errors=True)


class _TwoRuns(unittest.TestCase):
    """A first run writes the robot-state file; a second run on a fresh fake robot reads it."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='robotstate-')
        self.path = robot_state.path_in(self.dir)
        self.hs = []

    def tearDown(self):
        for h in self.hs:
            h.cleanup()
        shutil.rmtree(self.dir, ignore_errors=True)

    def harness(self, program=None, **kw):
        kw.setdefault('barcodes', ['C1'])
        h = Harness(program or programs.build(carts=1, start_home=False, final_home=False), state_path=self.path, **kw)
        self.hs.append(h)
        return h

    def first_run(self, **kw):
        h = self.harness(**kw)
        self.assertEqual(h.run(), 'completed', h.states())
        return h

    def second(self, first, **kw):
        """A second harness whose robot stands where the first one ended."""
        h = self.harness(**kw)
        h.robot_fake.gantry = dict(first.robot_fake.gantry)
        return h


class TestHomeOnlyWhenNeeded(_TwoRuns):
    def test_first_run_homes_and_writes_a_clean_state(self):
        h = self.first_run()
        self.assertEqual(setup_types(h), ['loadPipette', 'loadLabware', 'loadLabware', 'home',
                                          'moveToAddressableAreaForDropTip', 'dropTipInPlace'])
        self.assertIn('Homing: No Robot State', notes(h))
        self.assertIn('Clearing Any Tip Left On: No Robot State', notes(h))
        s = robot_state.load(self.path)
        self.assertTrue(s['clean'])
        self.assertTrue(s['tipDropped'])
        self.assertEqual(s['endState'], 'completed')
        self.assertEqual(s['position'], h.robot_fake.gantry)
        self.assertEqual(s['probeAdjust'], {'x': -1.3, 'y': -1.6})
        self.assertEqual(s['runId'], 'run-1')
        self.assertTrue(s['startedAt'] and s['endedAt'])
        # The program has no start Home: setup's full home is the run's only full home.
        full = [c for c in h.robot_fake.commands if c['commandType'] == 'home' and not c['params'].get('axes')]
        self.assertEqual(len(full), 1)

    def test_second_run_skips_home_and_tip_clear(self):
        first = self.first_run()
        h = self.second(first)
        self.assertEqual(h.run(), 'completed', h.states())
        st = setup_types(h)
        self.assertEqual(st, ['loadPipette', 'loadLabware', 'loadLabware', 'savePosition'])
        self.assertIn('Home Skipped: Robot Untouched Since Last Run', notes(h))
        self.assertIn('Tip Clear Skipped: Last Run Dropped Its Tip, Robot Untouched', notes(h))
        self.assertFalse([c for c in h.robot_fake.commands if c['commandType'] == 'home' and not c['params'].get('axes')])
        # The program's first step is a Z lift from the position setup read.
        self.assertEqual(h.commands()[0][:2], ('home', {'axes': ['rightZ']}))
        self.assertTrue(robot_state.load(self.path)['clean'])
        # One small runs read, never the full list.
        runs = [q for (m, p, q, b) in h.robot_fake.requests if p == '/runs']
        self.assertIn({'pageLength': '1'}, runs)

    def test_second_run_two_mounts_does_not_load_the_other_pipette(self):
        first = self.first_run()
        h = self.second(first)
        h.robot_fake.instruments = [{'mount': 'left', 'instrumentName': 'p300_single_gen2'},
                                    {'mount': 'right', 'instrumentName': 'p20_single_gen2'}]
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertEqual(len([c for c in h.robot_fake.commands if c['commandType'] == 'loadPipette']), 1)

    def _homes(self, h, reason):
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertIn('Homing: %s' % reason, notes(h))
        self.assertIn('Clearing Any Tip Left On: %s' % reason, notes(h))
        st = setup_types(h)
        self.assertIn('home', st)
        self.assertIn('moveToAddressableAreaForDropTip', st)

    def test_protocol_run_since_homes(self):
        first = self.first_run()
        h = self.second(first)
        h.robot_fake.protocol_runs = [{'id': 'old', 'createdAt': '2020-01-01T00:00:00Z', 'status': 'succeeded'},
                                      {'id': 'new', 'createdAt': '2099-01-01T00:00:00Z', 'status': 'succeeded'}]
        self._homes(h, 'Protocol Run Since Last Run')

    def test_gantry_moved_homes(self):
        first = self.first_run()
        h = self.second(first)
        h.robot_fake.gantry['x'] += 0.6
        self._homes(h, 'Gantry Moved Since Last Run')

    def test_must_home_homes(self):
        first = self.first_run()
        h = self.second(first)
        h.robot_fake.homed = False
        self._homes(h, 'Position Unknown')

    def test_motors_disengaged_homes(self):
        first = self.first_run()
        h = self.second(first)
        h.robot_fake.motors['x'] = False
        self._homes(h, 'Motors Disengaged')

    def test_motors_unreadable_homes(self):
        first = self.first_run()
        h = self.second(first)
        h.robot_fake.motors_status = 404
        self._homes(h, 'Motors Unreadable')

    def test_other_maintenance_run_homes(self):
        first = self.first_run()
        h = self.second(first)
        h.robot_fake.foreign_run = 'jog-run'
        h.robot_fake.foreign_commands = [{'id': 'f1', 'commandType': 'moveRelative', 'status': 'succeeded', 'completedAt': 'x'}]
        self._homes(h, 'Robot Used Since Last Run')

    def test_stopped_run_writes_unclean_state_and_next_run_homes(self):
        h = self.harness()
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        s = robot_state.load(self.path)
        self.assertFalse(s['clean'])
        self.assertEqual(s['endState'], 'stopped')
        self.assertIsNone(s['position'])
        h2 = self.second(h)
        self._homes(h2, 'Last Run Stopped')

    def test_completed_run_that_kept_its_tip_is_not_clean(self):
        p = programs.build(carts=1, start_home=False, final_home=False)
        p['tracks']['ot2'] = [s for s in p['tracks']['ot2'] if s['id'] != 'ot2.end.drop']
        h = self.harness(program=p)
        self.assertEqual(h.run(), 'completed', h.states())
        s = robot_state.load(self.path)
        self.assertFalse(s['clean'])
        self.assertFalse(s['tipDropped'])
        h2 = self.second(h)
        self._homes(h2, 'Last Run Kept Its Tip')

    def test_probe_off_after_skipped_home_homes_and_probes_again(self):
        first = self.first_run()
        s = robot_state.load(self.path)
        s['probeAdjust'] = {'x': 0.5, 'y': -1.6}   # this run's probe reads -1.3: 1.8 mm off
        robot_state.save(self.path, s)
        h = self.second(first, probes=[(12, 15), (12, 15)])
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertIn('Probe Off By 1.8 mm: Homing And Probing Again', notes(h))
        probe = [c for c in h.commands() if c[2] == 'ot2.start.probe']
        full = [i for i, c in enumerate(probe) if c[0] == 'home' and c[1] == {}]
        self.assertEqual(len(full), 1)
        sweeps = [c for c in probe if c[0] == 'moveToCoordinates' and c[1].get('speed') == 5.0]
        before = [c for c in probe[:full[0]] if c[0] == 'moveToCoordinates' and c[1].get('speed') == 5.0]
        self.assertTrue(before and len(sweeps) == 2 * len(before))
        adj = [e['detail']['value'] for e in h.events('var') if e['detail']['name'] == 'adjust']
        self.assertEqual(len(adj), 2)

    def test_probe_close_to_last_run_does_not_home(self):
        first = self.first_run()
        s = robot_state.load(self.path)
        s['probeAdjust'] = {'x': -0.5, 'y': -1.6}   # 0.8 mm off
        robot_state.save(self.path, s)
        h = self.second(first)
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertFalse([n for n in notes(h) if n.startswith('Probe Off By')])
        self.assertFalse([c for c in h.robot_fake.commands if c['commandType'] == 'home' and not c['params'].get('axes')])

    def test_probe_after_a_full_home_is_not_compared(self):
        robot_state.save(self.path, dict(CLEAN, clean=False, endState='stopped', probeAdjust={'x': 3.0, 'y': 3.0}))
        h = self.harness()
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertFalse([n for n in notes(h) if n.startswith('Probe Off By')])


class TestNoPlungerHome(unittest.TestCase):
    def tearDown(self):
        getattr(self, 'h', None) and self.h.cleanup()

    def drops(self, h):
        return [c['params'] for c in h.robot_fake.commands if c['commandType'] == 'dropTipInPlace']

    def test_every_eject_in_a_run_has_home_after_false(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.robot_fake.instruments = [{'mount': 'left', 'instrumentName': 'p300_single_gen2'},
                                    {'mount': 'right', 'instrumentName': 'p20_single_gen2'}]
        self.assertEqual(h.run(), 'completed', h.states())
        d = self.drops(h)
        self.assertEqual(len(d), 3)   # setup: both mounts; the program's drop
        self.assertTrue(all(x.get('homeAfter') is False for x in d), d)

    def test_safe_stop_eject_has_home_after_false(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        reached, release = h.robot_fake.gate('dispenseInPlace', 2)
        h.start()
        self.assertTrue(reached.wait(10))
        h.executor.handle_control({'seq': 1, 'action': 'stop'})
        release.set()
        self.assertEqual(h.wait(), 'stopped')
        safe = [c for c in h.commands() if c[2] == 'safe.drop' and c[0] == 'dropTipInPlace']
        self.assertEqual(safe[0][1], {'pipetteId': 'pip-real-1', 'homeAfter': False})
        self.assertTrue(all(x.get('homeAfter') is False for x in self.drops(h)))

    def test_other_mount_retry_over_trash_has_home_after_false(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        h.robot_fake.instruments = [{'mount': 'left', 'instrumentName': 'p300_single_gen2'},
                                    {'mount': 'right', 'instrumentName': 'p20_single_gen2'}]
        h.robot_fake.fail_on = {'dropTipInPlace': 2}
        self.assertEqual(h.run(), 'completed', h.states())
        self.assertTrue(all(x.get('homeAfter') is False for x in self.drops(h)))

    def test_aspirate_after_eject_is_the_engine_aspirate(self):
        # Nothing between an eject and the next aspirate needs a homed plunger: the engine's
        # aspirate prepares it (spec §14.2). No prepareToAspirate, no plunger home in the run.
        self.h = h = Harness(programs.build(carts=3, start_home=False, final_home=False), barcodes=['C1', 'C2', 'C3'])
        self.assertEqual(h.run(), 'completed', h.states())
        types = [c['commandType'] for c in h.robot_fake.commands]
        self.assertNotIn('prepareToAspirate', types)
        axes = [c['params'].get('axes') for c in h.robot_fake.commands if c['commandType'] == 'home']
        self.assertFalse([a for a in axes if a and any('Plunger' in x for x in a)])


class TestRobotTakenOver(unittest.TestCase):
    def tearDown(self):
        getattr(self, 'h', None) and self.h.cleanup()

    def robot(self, status, body):
        def http(method, url, body_=None, headers=None, timeout=5.0):
            return fakes._resp(status, body)
        r = Robot('http://r', http=http)
        r.run_id = 'mrun-1'
        return r

    def test_run_gone_answers(self):
        gone = [(404, fakes.RUN_GONE),
                (404, {'errors': [{'id': 'RunNotFound', 'detail': 'Run mrun-1 not found.'}]}),
                (409, {'errors': [{'id': 'RunNotCurrent', 'detail': 'not current'}]}),
                (409, {'errors': [{'id': 'RunStopped', 'detail': 'Run mrun-1 is not active.'}]})]
        for status, body in gone:
            with self.assertRaises(RunGone):
                self.robot(status, body).command('home', {})
            with self.assertRaises(RunGone):
                self.robot(status, body).enqueue('home', {})
            with self.assertRaises(RunGone):
                self.robot(status, body).get_command('cmd-1')

    def test_other_errors_are_plain_failures(self):
        for status, body in ((409, {'errors': [{'id': 'SomethingElse', 'detail': 'x'}]}), (422, {'errors': [{'detail': 'bad'}]}),
                             (500, {'message': 'boom'})):
            try:
                self.robot(status, body).command('home', {})
            except RunGone:
                self.fail('%d mapped to RunGone' % status)
            except CommandFailed:
                pass

    def current_run_reads(self, h):
        return len([1 for (m, p, q, b) in h.robot_fake.requests if p == '/maintenance_runs/current_run'])

    def test_no_current_run_read_per_motion_step(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        plays = len(h.arm_fake.plays)
        # preflight 1 + one before each play / fire / conveyor + teardown 1: never one per OT-2 step
        self.assertLessEqual(self.current_run_reads(h), plays + 2)
        self.assertGreater(len(h.commands()), 3 * (plays + 2))

    def test_taken_over_mid_run(self):
        for la in (1, 3):
            h = Harness(programs.build(carts=1, lookahead=la), barcodes=['C1'])
            try:
                h.robot_fake.taken_over_after = 30
                self.assertEqual(h.run(), 'failed')
                last = h.events('run_state')[-1]
                self.assertEqual(last['detail']['reason'], 'Robot Taken Over')
                self.assertEqual(h.robot_fake.deleted, [])
                self.assertFalse([c for c in h.commands() if c[2].startswith('safe.')])
                self.assertIsNone(h.executor.robot_run_id)
            finally:
                h.cleanup()

    def test_run_gone_but_still_current_is_a_command_failure(self):
        """A 404 while current_run still names our run: the original failure, not Taken Over."""
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        inner = h.robot_fake._command
        n = {'k': 0}

        def cmd(data, query):
            if data['commandType'] == 'pickUpTip':
                n['k'] += 1
                if n['k'] == 1:
                    return fakes._resp(404, fakes.RUN_GONE)
            return inner(data, query)
        h.robot_fake._command = cmd
        self.assertEqual(h.run(), 'failed')
        reason = h.events('run_state')[-1]['detail']['reason']
        self.assertIn('Robot Command Failed', reason)
        self.assertNotIn('Taken Over', reason)


class TestTouchTip(unittest.TestCase):
    def tearDown(self):
        getattr(self, 'h', None) and self.h.cleanup()

    def test_radius_and_speed_from_the_step(self):
        self.h = h = Harness(programs.build(carts=1, touch={'radius': 0.5, 'speed': 30}), barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        touch = [c[1] for c in h.commands() if c[0] == 'touchTip']
        self.assertTrue(touch)
        self.assertTrue(all((t['radius'], t['speed']) == (0.5, 30.0) for t in touch))

    def test_defaults_without_them(self):
        self.h = h = Harness(programs.build(carts=1), barcodes=['C1'])
        self.assertEqual(h.run(), 'completed', h.states())
        touch = [c[1] for c in h.commands() if c[0] == 'touchTip']
        self.assertTrue(all((t['radius'], t['speed']) == (1.0, 60.0) for t in touch))

    def test_out_of_range_refused(self):
        for touch in ({'radius': 2}, {'radius': 0.05}, {'speed': 0}, {'speed': 120}, {'speed': 'fast'}):
            with self.assertRaises(prog.ProgramError):
                prog.parse(json.dumps(programs.build(carts=1, touch=touch)))


class TestLookahead3(unittest.TestCase):
    def run_program(self, la, carts, **kw):
        decisions = {1: 'fill', 2: 'skip', 3: 'fill'} if carts == 3 else None
        h = Harness(programs.build(carts=carts, lookahead=la, **kw), barcodes=['C%d' % (i + 1) for i in range(carts)],
                    decisions=decisions)
        try:
            self.assertEqual(h.run(), 'completed', h.states())
            seq = [(c['commandType'], json.dumps(c['params'], sort_keys=True)) for c in h.robot_fake.commands]
            guard = [e for e in h.events() if 'Collision Guard' in json.dumps(e)]
            queued = [q for (m, p, q, b) in h.robot_fake.requests
                      if m == 'POST' and p.endswith('/commands') and q.get('waitUntilComplete') == 'false']
            return seq, guard, queued, h.arm_fake.plays
        finally:
            h.cleanup()

    def test_same_commands_as_lookahead_1(self):
        for carts in (1, 3):
            for kw in ({}, {'start_home': False, 'final_home': False}):
                one, g1, _, plays1 = self.run_program(1, carts, **kw)
                three, g3, queued, plays3 = self.run_program(3, carts, **kw)
                self.assertEqual(three, one, 'carts=%d %s' % (carts, kw))
                self.assertEqual(plays3, plays1)
                self.assertEqual(g1 + g3, [])
                self.assertTrue(queued)

    def test_arm_never_starts_with_ot2_moves_queued_into_its_zone(self):
        """Every signal flushes the OT-2 queue first: when the arm claims its move, nothing queued remains."""
        h = Harness(programs.build(carts=3, lookahead=3), barcodes=['C1', 'C2', 'C3'])
        seen = []
        inner = h.executor._claim_arm

        def claim():
            seen.append((list(h.executor.pending), list(h.executor.inflight)))
            return inner()
        h.executor._claim_arm = claim
        try:
            self.assertEqual(h.run(), 'completed', h.states())
            self.assertTrue(seen)
            for pending, inflight in seen:
                self.assertFalse([t for t in inflight if h.executor._in_zone(t)])
        finally:
            h.cleanup()

    def test_claim_ot2_checks_queued_targets(self):
        h = Harness(programs.build(carts=1, lookahead=3))
        try:
            ex = h.executor
            ex.program = prog.parse(h.assignment['programJson'])
            ex.pos = {'x': 10.0, 'y': 300.0, 'z': 200.0}
            ex.inflight = [{'x': 200.0, 'y': 140.0, 'z': 50.0}]   # a queued move into the stage
            ex.arm_busy = True
            with self.assertRaises(Exception) as cm:
                ex._claim_ot2({'x': 10.0, 'y': 300.0, 'z': 200.0})
            self.assertIn('Collision Guard', str(cm.exception))
        finally:
            h.cleanup()

    def test_stop_during_a_queued_batch_safe_stops(self):
        h = Harness(programs.build(carts=1, lookahead=3), barcodes=['C1'])
        try:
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
            # Every queued command settled and was journaled before the Safe Stop's first move.
            ids = [e['detail']['robotCommandId'] for e in h.events('robot_command')]
            self.assertEqual(len(ids), len(set(ids)))
            sent = [c['id'] for c in h.robot_fake.commands]
            self.assertEqual(sorted(ids, key=lambda i: int(i.split('-')[1])), sent)
            first_safe = [i for i, c in enumerate(h.commands()) if c[2].startswith('safe.')][0]
            self.assertFalse([c for c in h.commands()[first_safe:] if not c[2].startswith('safe.')])
            self.assertEqual(h.robot_fake.deleted, ['mrun-1'])
        finally:
            h.cleanup()


if __name__ == '__main__':
    unittest.main()


class TestCommandReadRetry(unittest.TestCase):
    """0.6.2: a status read with no answer is asked again until the robot is silent 30 s."""

    def robot(self, fails):
        clock = {'t': 0.0}
        calls = []

        def http(method, url, body_=None, headers=None, timeout=5.0):
            calls.append(url)
            if len(calls) <= fails:
                clock['t'] += timeout
                raise LinkError('GET %s: timed out' % url)
            return fakes._resp(200, {'data': {'id': 'cmd-1', 'status': 'succeeded'}})

        def sleep(s):
            clock['t'] += s
        r = Robot('http://r', http=http, sleep=sleep, clock=lambda: clock['t'])
        r.run_id = 'mrun-1'
        return r, calls

    def test_a_silent_robot_is_asked_again(self):
        r, calls = self.robot(2)
        self.assertEqual(r.get_command('cmd-1')['status'], 'succeeded')
        self.assertEqual(len(calls), 3)
        self.assertEqual(r.read_retries, 2)

    def test_a_34_s_silence_is_ridden_out(self):
        r, calls = self.robot(4)  # B07 2026-12-09: no answer for 34 s, then answers
        self.assertEqual(r.get_command('cmd-1')['status'], 'succeeded')

    def test_gives_up_after_120_s_of_silence(self):
        r, calls = self.robot(100)
        with self.assertRaises(LinkError):
            r.get_command('cmd-1')
        self.assertEqual(len(calls), 12)  # no answer at 10, 20.5 ... 125.5 s: silent 120 s, gives up
